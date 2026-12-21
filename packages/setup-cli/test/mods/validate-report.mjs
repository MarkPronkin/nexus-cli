import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const MAX_MOD_VALIDATE_REPORT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

export const EXPECTED_MOD_EVENTS = [
  "command.run",
  "prompt.submit",
  "session.end",
  "session.start",
  "turn.complete",
  "ui.render",
];

export const EXPECTED_UI_RENDER_COMPONENTS = [
  "AbovePrompt",
  "PromptHint",
];

/**
 * Validate `claude plugin validate --json` output for ultrafast-fireworks.
 * Returns a list of failure descriptions; empty means valid.
 *
 * @param {unknown} report
 * @returns {string[]}
 */
export function checkModValidateReport(report) {
  const failures = [];
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    return ["report is not a JSON object"];
  }
  const r = /** @type {Record<string, any>} */ (report);
  if (r.success !== true) {
    failures.push(`report.success is ${String(r.success)}`);
  }
  if (!r.manifest || typeof r.manifest !== "object" || Array.isArray(r.manifest) || !Array.isArray(r.manifest.errors)) {
    failures.push("expected manifest.errors array");
  } else if (r.manifest.errors.length > 0) {
    failures.push(`manifest errors: ${JSON.stringify(r.manifest.errors)}`);
  }
  if (!Array.isArray(r.contents) || r.contents.length === 0) {
    failures.push("expected non-empty contents validation entries");
    return failures;
  }
  for (const entry of r.contents) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      failures.push("expected contents entry object");
      continue;
    }
    const label = typeof entry.file === "string" && entry.file ? entry.file : "unknown";
    if (!Array.isArray(entry.errors)) {
      failures.push(`expected errors array in ${label}`);
    } else if (entry.errors.length > 0) {
      failures.push(`errors in ${label}: ${JSON.stringify(entry.errors)}`);
    }
    if (!Array.isArray(entry.warnings)) {
      failures.push(`expected warnings array in ${label}`);
    } else if (entry.warnings.length > 0) {
      failures.push(`warnings in ${label}: ${JSON.stringify(entry.warnings)}`);
    }
  }
  const hooksEntry = r.contents.find(
    (entry) => entry?.type === "hooks" && Array.isArray(entry.modules) && entry.modules.length > 0,
  );
  if (!hooksEntry) {
    failures.push("expected scanned hooks module entry");
    return failures;
  }
  const registerMod = hooksEntry.modules.find((mod) => mod?.module === "./register.tsx");
  if (!registerMod) {
    failures.push("expected ./register.tsx in scanned hooks modules");
    return failures;
  }
  if (!Array.isArray(registerMod.uses?.events)) {
    failures.push("expected registerMod.uses.events array");
  } else {
    const actualEvents = [...registerMod.uses.events].sort();
    if (
      actualEvents.length !== EXPECTED_MOD_EVENTS.length
      || actualEvents.some((event, index) => event !== EXPECTED_MOD_EVENTS[index])
    ) {
      failures.push(
        `unexpected scanned events: got ${JSON.stringify(actualEvents)}, expected ${JSON.stringify(EXPECTED_MOD_EVENTS)}`,
      );
    }
  }
  if (!Array.isArray(registerMod.hooks)) {
    failures.push("expected registerMod.hooks array");
  } else {
    const actualRenderComponents = registerMod.hooks
      .filter((hook) => hook?.pattern === "ui.render")
      .map((hook) => hook?.matcher?.has?.component?.is ?? null)
      .sort();
    if (
      actualRenderComponents.length !== EXPECTED_UI_RENDER_COMPONENTS.length
      || actualRenderComponents.some((component, index) => component !== EXPECTED_UI_RENDER_COMPONENTS[index])
    ) {
      failures.push(
        `unexpected scanned ui.render components: got ${JSON.stringify(actualRenderComponents)}, expected ${JSON.stringify(EXPECTED_UI_RENDER_COMPONENTS)}`,
      );
    }
  }
  return failures;
}

function killChildGroup(child, signal) {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (err?.code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Run a subprocess with bounded stdout/stderr capture and process-group
 * SIGTERM -> SIGKILL deadline enforcement.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number, killAfterMs?: number, maxBytes?: number }} [options]
 */
export async function runBoundedCommand(bin, args, {
  env,
  timeoutMs = 55_000,
  killAfterMs = 5_000,
  maxBytes = MAX_MOD_VALIDATE_REPORT_BYTES,
} = {}) {
  return await new Promise((resolve) => {
    const child = spawn(bin, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });

    const stdoutChunks = [];
    let stdoutBytes = 0;
    let stdoutOverflow = false;
    const stderrChunks = [];
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let termTimer = null;
    let killTimer = null;

    const cleanupTimers = () => {
      if (termTimer) {
        clearTimeout(termTimer);
        termTimer = null;
      }
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdoutOverflow,
        timedOut,
        ...result,
      });
    };

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const limit = maxBytes + 1;
      if (stdoutBytes < limit) {
        const remaining = limit - stdoutBytes;
        stdoutChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
        stdoutBytes += Math.min(buf.length, remaining);
      }
      if (stdoutBytes > maxBytes && !stdoutOverflow) {
        stdoutOverflow = true;
        killChildGroup(child, "SIGKILL");
        finish({ status: null, signal: "SIGKILL", error: undefined });
      }
    });

    child.stderr?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes < MAX_STDERR_BYTES) {
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        stderrChunks.push(buf.length <= remaining ? buf : buf.subarray(0, remaining));
        stderrBytes += Math.min(buf.length, remaining);
      }
    });

    child.once("error", (error) => {
      finish({ status: null, signal: null, error });
    });

    child.once("close", (status, signal) => {
      finish({ status, signal, error: undefined });
    });

    if (timeoutMs > 0) {
      termTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killChildGroup(child, "SIGTERM");
        killTimer = setTimeout(() => {
          if (settled) return;
          killChildGroup(child, "SIGKILL");
          finish({ status: null, signal: "SIGKILL", error: undefined });
        }, Math.max(0, killAfterMs));
      }, timeoutMs);
    }
  });
}

async function runCliValidate(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      console.error(`invalid argument: ${flag ?? ""}`);
      process.exit(1);
    }
    opts[flag.slice(2)] = value;
  }
  const home = opts.home;
  const validatePath = opts.path;
  const modDir = opts["mod-dir"];
  const reportPath = opts.report;
  const timeoutMs = Number(opts["timeout-ms"] ?? 55_000);
  const killAfterMs = Number(opts["kill-after-ms"] ?? 5_000);
  if (!home || !validatePath || !modDir || !reportPath) {
    console.error("usage: validate-report.mjs --run --home <dir> --path <PATH> --mod-dir <dir> --report <file> [--timeout-ms <ms>] [--kill-after-ms <ms>]");
    process.exit(1);
  }
  if (
    !Number.isInteger(timeoutMs)
    || timeoutMs < 1
    || !Number.isInteger(killAfterMs)
    || killAfterMs < 0
    || timeoutMs + killAfterMs > 60_000
  ) {
    console.error(`invalid timeout budget: timeout=${opts["timeout-ms"]} killAfter=${opts["kill-after-ms"]}`);
    process.exit(1);
  }

  mkdirSync(home, { recursive: true });
  mkdirSync(path.dirname(reportPath), { recursive: true });

  const res = await runBoundedCommand("claude", ["plugin", "validate", "--json", modDir], {
    env: { HOME: home, PATH: validatePath },
    timeoutMs,
    killAfterMs,
    maxBytes: MAX_MOD_VALIDATE_REPORT_BYTES,
  });

  writeFileSync(reportPath, res.stdout);

  if (res.stdoutOverflow) {
    const preview = res.stdout.subarray(0, 4096).toString("utf8");
    if (preview) console.error(preview);
    console.error(`mod validation failed: report exceeds ${MAX_MOD_VALIDATE_REPORT_BYTES} byte limit`);
    process.exit(1);
  }
  if (res.timedOut) {
    if (res.stderr) console.error(res.stderr.slice(0, 4096));
    console.error(`mod validation failed: claude plugin validate timed out after ${timeoutMs}ms`);
    process.exit(124);
  }
  if (res.error) {
    console.error(`mod validation failed: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    const preview = res.stdout.subarray(0, 4096).toString("utf8");
    if (preview) console.error(preview);
    if (res.stderr) console.error(res.stderr.slice(0, 4096));
    process.exit(res.status || 1);
  }

  let report;
  try {
    report = JSON.parse(res.stdout.toString("utf8"));
  } catch (err) {
    const preview = res.stdout.subarray(0, 4096).toString("utf8");
    if (preview) console.error(preview);
    console.error(`mod validation failed: invalid JSON report (${err instanceof Error ? err.message : String(err)})`);
    process.exit(1);
  }

  const failures = checkModValidateReport(report);
  if (failures.length > 0) {
    const preview = res.stdout.subarray(0, 4096).toString("utf8");
    if (preview) console.error(preview);
    for (const line of failures) {
      console.error(`mod validation failed: ${line}`);
    }
    process.exit(1);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (process.argv[2] === "--run") {
    await runCliValidate(process.argv.slice(3));
  } else {
    const reportPath = process.argv[2];
    if (!reportPath) {
      console.error("usage: validate-report.mjs <report.json>");
      process.exit(1);
    }
    let reportSize;
    try {
      reportSize = statSync(reportPath).size;
    } catch (err) {
      console.error(`mod validation failed: could not read report (${err instanceof Error ? err.message : String(err)})`);
      process.exit(1);
    }
    if (reportSize > MAX_MOD_VALIDATE_REPORT_BYTES) {
      console.error(`mod validation failed: report exceeds ${MAX_MOD_VALIDATE_REPORT_BYTES} byte limit (${reportSize} bytes)`);
      process.exit(1);
    }
    let rawReport;
    try {
      rawReport = readFileSync(reportPath, "utf8");
    } catch (err) {
      console.error(`mod validation failed: could not read report (${err instanceof Error ? err.message : String(err)})`);
      process.exit(1);
    }
    let report;
    try {
      report = JSON.parse(rawReport);
    } catch (err) {
      console.error(`mod validation failed: invalid JSON report (${err instanceof Error ? err.message : String(err)})`);
      process.exit(1);
    }
    const failures = checkModValidateReport(report);
    if (failures.length > 0) {
      for (const line of failures) {
        console.error(`mod validation failed: ${line}`);
      }
      process.exit(1);
    }
  }
}
