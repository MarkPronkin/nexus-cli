import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import {
  SESSION_RECORD_TTL_MS,
  filterNexusSessions,
  hasNexusSessionRecord,
  isSessionRecordExpired,
  recordedNexusSessionIds,
  sessionRecordDir,
  sessionRecordPath,
} from "../../../lib/harnesses/claude/session-records.mjs";
import { SESSION_RECORD_PRUNE_LIMIT, claimSessionPriceHealing, recordNexusSession } from "../../../lib/harnesses/claude/statusline-refresh.mjs";
import { renderClaudeStatusLine } from "../../../lib/harnesses/claude/statusline.mjs";
import {
  NEXUS_ONLY_LIMITS,
  claudeUsageScope,
  findClaudeSessionLogs,
  readClaudeUsages,
} from "../../../lib/harnesses/claude/usage/report.mjs";
import { listRecentClaudeUsageSessions } from "../../../lib/harnesses/claude/usage/session-picker.mjs";
import { runFireconnect } from "../../helpers.mjs";

const RECORDED = "11111111-1111-4111-8111-111111111111";
const UNRECORDED = "22222222-2222-4222-8222-222222222222";
// The suite runs under NEXUS_TEST=1, where recording is opt-in.
const ON = { NEXUS_TEST: "1", NEXUS_SESSION_RECORDS: "1" };

async function withHome(fn) {
  const home = mkdtempSync(path.join(os.tmpdir(), "nexus-session-records-"));
  try {
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function transcriptPath(home, id) {
  return path.join(home, ".claude", "projects", "repo", `${id}.jsonl`);
}

async function seedTranscript(home, id, model = "claude-opus-4-8") {
  const file = transcriptPath(home, id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify({
    type: "assistant",
    message: { id: `msg_${id.slice(0, 4)}`, model, usage: { input_tokens: 1000, output_tokens: 100 } },
  })}\n`);
  return file;
}

describe("recordNexusSession", () => {
  it("writes one private local record per session and is a no-op afterwards", async () => {
    await withHome((home) => {
      const args = { home, transcriptPath: transcriptPath(home, RECORDED), env: ON, now: 1_000 };
      assert.equal(recordNexusSession(args), true);
      const file = sessionRecordPath(home, RECORDED);
      assert.equal(file, path.join(home, ".nexus", "statusline-refresh", "sessions", RECORDED));
      assert.equal(hasNexusSessionRecord(home, RECORDED), true);
      if (process.platform !== "win32") {
        assert.equal(statSync(file).mode & 0o777, 0o600);
        assert.equal(statSync(sessionRecordDir(home)).mode & 0o777, 0o700);
      }
      const { mtimeMs } = statSync(file);
      assert.equal(recordNexusSession({ ...args, now: 2_000 }), false, "later turns write nothing");
      assert.equal(statSync(file).mtimeMs, mtimeMs);
      assert.deepEqual(readdirSync(sessionRecordDir(home)), [RECORDED]);
    });
  });

  it("stays off under the kill switch and, in specs, without the opt-in", async () => {
    await withHome((home) => {
      const transcript = transcriptPath(home, RECORDED);
      assert.equal(recordNexusSession({ home, transcriptPath: transcript, env: { NEXUS_SESSION_RECORDS: "0" } }), false);
      assert.equal(recordNexusSession({ home, transcriptPath: transcript, env: { NEXUS_TEST: "1" } }), false);
      assert.equal(existsSync(path.join(home, ".nexus")), false);
      assert.equal(recordNexusSession({ home, transcriptPath: transcript, env: {} }), true, "on by default outside specs");
    });
  });

  it("records nothing for a path that is not a session transcript", async () => {
    await withHome((home) => {
      for (const bad of ["", "/t/notes.jsonl", "/t/../../etc/passwd.jsonl", `/t/${RECORDED}.txt`]) {
        assert.equal(recordNexusSession({ home, transcriptPath: bad, env: ON }), false, bad);
      }
      assert.equal(recordNexusSession({ home: "", transcriptPath: transcriptPath(home, RECORDED), env: ON }), false);
      assert.equal(existsSync(path.join(home, ".nexus")), false);
    });
  });

  it("never throws when the record cannot be written", async () => {
    await withHome((home) => {
      mkdirSync(path.join(home, ".nexus"));
      writeFileSync(path.join(home, ".nexus", "statusline-refresh"), "not a directory");
      assert.equal(recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON }), false);
      assert.equal(hasNexusSessionRecord(home, RECORDED), false);
    });
  });

  it("refuses a record store that links elsewhere and deletes nothing there", { skip: process.platform === "win32" }, async () => {
    await withHome((home) => {
      const elsewhere = path.join(home, "elsewhere");
      mkdirSync(elsewhere);
      const bystander = path.join(elsewhere, "old-notes.txt");
      writeFileSync(bystander, "keep");
      const longAgo = new Date(Date.now() - 2 * SESSION_RECORD_TTL_MS);
      utimesSync(bystander, longAgo, longAgo);
      mkdirSync(path.join(home, ".nexus", "statusline-refresh"), { recursive: true, mode: 0o700 });
      symlinkSync(elsewhere, sessionRecordDir(home));

      assert.equal(recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON }), false);
      assert.deepEqual(readdirSync(elsewhere), ["old-notes.txt"]);
    });
  });

  it("prunes a bounded number of records per new session", async () => {
    await withHome((home) => {
      recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON });
      const dir = sessionRecordDir(home);
      const longAgo = new Date(Date.now() - 2 * SESSION_RECORD_TTL_MS);
      const stale = SESSION_RECORD_PRUNE_LIMIT + 50;
      for (let index = 0; index < stale; index += 1) {
        const file = path.join(dir, `${String(index).padStart(8, "0")}-0000-4000-8000-000000000000`);
        writeFileSync(file, "0");
        utimesSync(file, longAgo, longAgo);
      }
      recordNexusSession({ home, transcriptPath: transcriptPath(home, UNRECORDED), env: ON });
      const left = readdirSync(dir).length;
      assert.ok(left >= 50 && left < stale, `left ${left}`);
      assert.equal(hasNexusSessionRecord(home, RECORDED), true);
    });
  });

  it("leaves files it did not name and ignores an expired record cleanup has not reached", async () => {
    await withHome((home) => {
      recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON });
      const dir = sessionRecordDir(home);
      const longAgo = new Date(Date.now() - 2 * SESSION_RECORD_TTL_MS);
      writeFileSync(path.join(dir, "notes.txt"), "keep");
      utimesSync(path.join(dir, "notes.txt"), longAgo, longAgo);
      utimesSync(sessionRecordPath(home, RECORDED), longAgo, longAgo);

      assert.equal(hasNexusSessionRecord(home, RECORDED), false);
      assert.deepEqual([...recordedNexusSessionIds(home)], []);

      recordNexusSession({ home, transcriptPath: transcriptPath(home, UNRECORDED), env: ON });
      assert.deepEqual(readdirSync(dir).sort(), [UNRECORDED, "notes.txt"]);

      // A resumed session whose record expired is recorded again.
      const stale = sessionRecordPath(home, UNRECORDED);
      utimesSync(stale, longAgo, longAgo);
      assert.equal(recordNexusSession({ home, transcriptPath: transcriptPath(home, UNRECORDED), env: ON }), true);
      assert.equal(hasNexusSessionRecord(home, UNRECORDED), true);
    });
  });

  it("records under USERPROFILE when HOME is unset", async () => {
    await withHome(async (home) => {
      await seedTranscript(home, RECORDED);
      await renderClaudeStatusLine(
        { transcript_path: transcriptPath(home, RECORDED), model: { id: "claude-opus-4-8" } },
        { home: "", env: { ...ON, USERPROFILE: home, NEXUS_CREDIT_STATUS: "0" } },
      );
      assert.equal(hasNexusSessionRecord(home, RECORDED), true);
    });
  });

  it("never throws when ~/.nexus is a file", async () => {
    await withHome((home) => {
      writeFileSync(path.join(home, ".nexus"), "not a directory");
      assert.equal(recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON }), false);
    });
  });

  it("keeps records 90 days, apart from the 7-day price-heal markers", async () => {
    await withHome((home) => {
      const now = Date.now();
      const day = 86_400_000;
      const aged = (id, days) => {
        recordNexusSession({ home, transcriptPath: transcriptPath(home, id), env: ON });
        const at = new Date(now - days * day);
        utimesSync(sessionRecordPath(home, id), at, at);
      };
      const eightDays = "33333333-3333-4333-8333-333333333333";
      const ninetyOneDays = "44444444-4444-4444-8444-444444444444";
      aged(eightDays, 8);
      aged(ninetyOneDays, 91);

      // The marker prune walks the parent directory; it must leave records alone.
      const prev = process.env.NEXUS_TEST;
      delete process.env.NEXUS_TEST;
      try {
        claimSessionPriceHealing({
          home,
          transcriptPath: transcriptPath(home, RECORDED),
          usage: { models: [{ label: "Mystery", cost: null }] },
        });
      } finally {
        process.env.NEXUS_TEST = prev;
      }
      assert.deepEqual(readdirSync(sessionRecordDir(home)).sort(), [eightDays, ninetyOneDays]);
      // Readers already ignore the expired one, before any cleanup.
      assert.deepEqual([...recordedNexusSessionIds(home)], [eightDays]);

      // The next new session prunes what is past 90 days, and only that.
      assert.equal(recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON, now }), true);
      assert.deepEqual(readdirSync(sessionRecordDir(home)).sort(), [RECORDED, eightDays]);
    });
  });

  it("expires strictly after the retention window", () => {
    assert.equal(SESSION_RECORD_TTL_MS, 90 * 86_400_000);
    assert.equal(isSessionRecordExpired(SESSION_RECORD_TTL_MS), false);
    assert.equal(isSessionRecordExpired(SESSION_RECORD_TTL_MS + 1), true);
  });
});

describe("session record lookups", () => {
  it("read a missing store as no records", async () => {
    await withHome((home) => {
      assert.equal(hasNexusSessionRecord(home, RECORDED), false);
      assert.equal(recordedNexusSessionIds(home).size, 0);
      assert.equal(sessionRecordPath(home, "../escape"), "");
      assert.equal(sessionRecordPath("", RECORDED), "");
    });
  });

  it("filters only when asked, keeping order and ignoring case", () => {
    const ids = [UNRECORDED, RECORDED.toUpperCase(), "not-recorded"];
    const recorded = new Set([RECORDED]);
    assert.equal(filterNexusSessions(ids, recorded, false), ids);
    assert.deepEqual(filterNexusSessions(ids, recorded, true), [RECORDED.toUpperCase()]);
    assert.deepEqual(filterNexusSessions(ids, new Set(), true), []);
  });
});

describe("the Nexus status line", () => {
  it("records the session it renders, and still renders when it cannot", async () => {
    await withHome(async (home) => {
      const transcript = await seedTranscript(home, RECORDED);
      const input = { transcript_path: transcript, model: { id: "claude-opus-4-8" } };
      const line = await renderClaudeStatusLine(input, { home, env: ON });
      assert.ok(line.length > 0);
      assert.equal(hasNexusSessionRecord(home, RECORDED), true);

      const other = await seedTranscript(home, UNRECORDED);
      const off = await renderClaudeStatusLine({ ...input, transcript_path: other }, { home, env: { ...ON, NEXUS_SESSION_RECORDS: "0" } });
      assert.ok(off.length > 0);
      assert.equal(hasNexusSessionRecord(home, UNRECORDED), false);
    });
  });
});

describe("nexus claude usage --nexus-only", () => {
  async function seedBoth(home) {
    await seedTranscript(home, RECORDED, "accounts/fireworks/models/glm-5p2");
    await seedTranscript(home, UNRECORDED, "gpt-5.5");
    const later = new Date(Date.now() + 5_000);
    utimesSync(transcriptPath(home, UNRECORDED), later, later);
    recordNexusSession({ home, transcriptPath: transcriptPath(home, RECORDED), env: ON });
  }

  it("keeps every session by default and only recorded ones with the flag", async () => {
    await withHome(async (home) => {
      await seedBoth(home);
      const all = await findClaudeSessionLogs({ home, lastN: 5 });
      assert.deepEqual(all.map((file) => path.basename(file, ".jsonl")), [UNRECORDED, RECORDED]);
      const only = await findClaudeSessionLogs({ home, lastN: 5, nexusOnly: true });
      assert.deepEqual(only.map((file) => path.basename(file, ".jsonl")), [RECORDED]);

      // The filter runs before --last-n: the newest session being unrecorded
      // must not use up the one slot.
      const group = await readClaudeUsages({ home, lastN: 1, nexusOnly: true });
      assert.equal(group.sessions.length, 1);
      assert.equal(path.basename(group.sessions[0].path, ".jsonl"), RECORDED);

      const picker = await listRecentClaudeUsageSessions({ home, nexusOnly: true });
      assert.deepEqual(picker.map(({ filePath }) => path.basename(filePath, ".jsonl")), [RECORDED]);
      assert.equal((await listRecentClaudeUsageSessions({ home })).length, 2);
    });
  });

  it("refuses an unrecorded --session, by id and by path, and says why", async () => {
    await withHome(async (home) => {
      await seedBoth(home);
      const limits = new RegExp(NEXUS_ONLY_LIMITS.replace(/[.,]/g, "\\$&"));
      await assert.rejects(findClaudeSessionLogs({ home, session: "2222", nexusOnly: true }), limits);
      await assert.rejects(findClaudeSessionLogs({ home, session: transcriptPath(home, UNRECORDED), nexusOnly: true }), limits);
      assert.equal((await findClaudeSessionLogs({ home, session: "1111", nexusOnly: true })).length, 1);
      await assert.rejects(findClaudeSessionLogs({ home, session: "2222", nexusOnly: true }), /NEXUS_SESSION_RECORDS=0/);
      // "-4" matches both ids; the newer one is unrecorded, and the recorded one is still found.
      assert.deepEqual(
        await findClaudeSessionLogs({ home, session: "-4", nexusOnly: true }),
        [transcriptPath(home, RECORDED)],
      );
      assert.equal((await findClaudeSessionLogs({ home, session: transcriptPath(home, RECORDED), nexusOnly: true })).length, 1);
    });
  });

  it("says so when no session has a record", async () => {
    await withHome(async (home) => {
      await seedTranscript(home, UNRECORDED);
      await assert.rejects(
        findClaudeSessionLogs({ home, lastN: 5, nexusOnly: true }),
        /No Claude Code session under .* has a record of running while Nexus routing was on\. .*Run without --nexus-only to see every session\./,
      );
    });
  });

  it("describes the scope in one place", () => {
    assert.deepEqual(claudeUsageScope(), {
      source: "local-logs",
      estimate: true,
      sessions: "all",
      note: "Estimated from local Claude Code transcripts. Sessions are picked from every Claude Code session on this machine, whether or not it ran through Nexus.",
    });
    assert.deepEqual(claudeUsageScope({ nexusOnly: true }), {
      source: "local-logs",
      estimate: true,
      sessions: "nexus-only",
      note: `Estimated from local Claude Code transcripts. Only sessions that ran while Nexus routing was on. ${NEXUS_ONLY_LIMITS}`,
    });
    assert.equal(
      NEXUS_ONLY_LIMITS,
      "Sessions from before Nexus recorded them, or run with your own status line, have no record and are left out.",
    );
  });

  it("is exposed through the CLI: --json gains scope, existing fields stay, default output is unchanged", async () => {
    await withHome(async (home) => {
      await seedBoth(home);
      const env = { HOME: home, NEXUS_CREDIT_STATUS: "0" };

      const all = await runFireconnect(["claude", "usage", "--last-n", "5", "--json"], env);
      assert.equal(all.code, 0, all.stderr);
      const allJson = JSON.parse(all.stdout);
      assert.equal(allJson.sessions.length, 2);
      assert.deepEqual(allJson.scope, claudeUsageScope());

      const only = await runFireconnect(["claude", "usage", "--last-n", "5", "--nexus-only", "--json"], env);
      assert.equal(only.code, 0, only.stderr);
      const onlyJson = JSON.parse(only.stdout);
      assert.deepEqual(onlyJson.scope, claudeUsageScope({ nexusOnly: true }));
      assert.equal(onlyJson.sessions.length, 1);
      assert.equal(onlyJson.grandRequests, 1);
      const { scope: _scope, ...withoutScope } = allJson;
      assert.deepEqual(Object.keys(onlyJson).sort(), Object.keys(allJson).sort());
      assert.deepEqual(withoutScope, await readClaudeUsages({ home, lastN: 5 }).then((group) => JSON.parse(JSON.stringify(group))));

      const single = await runFireconnect(["claude", "usage", "--json"], env);
      assert.equal(JSON.parse(single.stdout).scope.sessions, "all");
      const singleOnly = await runFireconnect(["claude", "usage", "--nexus-only", "--json"], env);
      const singleJson = JSON.parse(singleOnly.stdout);
      assert.equal(singleJson.scope.sessions, "nexus-only");
      assert.equal(path.basename(singleJson.path, ".jsonl"), RECORDED);

      const plain = await runFireconnect(["claude", "usage", "--last-n", "5", "--plain"], env);
      assert.equal(plain.code, 0, plain.stderr);
      assert.ok(!plain.stderr.includes("Nexus routing"), plain.stderr);
      assert.ok(plain.stdout.includes("gpt-5.5"));
      const plainOnly = await runFireconnect(["claude", "usage", "--last-n", "5", "--nexus-only", "--plain"], env);
      assert.equal(plainOnly.code, 0, plainOnly.stderr);
      assert.ok(!plainOnly.stdout.includes("gpt-5.5"), plainOnly.stdout);
      assert.ok(plainOnly.stderr.includes(`Showing only sessions that ran while Nexus routing was on. ${NEXUS_ONLY_LIMITS}`));

      const refused = await runFireconnect(["claude", "usage", "--session", "2222", "--nexus-only", "--json"], env);
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /has no record of running while Nexus routing was on/);
    });
  });

  it("is a Claude usage flag only, and is documented with its limits", async () => {
    await withHome(async (home) => {
      const env = { HOME: home };
      for (const args of [
        ["codex", "usage", "--nexus-only"],
        ["claude", "status", "--nexus-only"],
        ["status", "--nexus-only"],
        ["banner", "--nexus-only"],
      ]) {
        const result = await runFireconnect(args, env);
        assert.notEqual(result.code, 0, args.join(" "));
        assert.match(result.stderr, /--nexus-only applies only to `nexus claude usage`\./, args.join(" "));
      }
      const help = await runFireconnect(["claude", "help"], env);
      assert.match(help.stdout.replace(/\s+/g, " "), /--nexus-only Only sessions that ran while Nexus routing was on\. Leaves out sessions from before Nexus recorded them, or run with your own status line\./);
    });
  });
});
