/**
 * The live cost meter's screen: a Dashboard that accumulates session-log records
 * into per-turn and per-model tallies, and the tail loop that feeds it.
 *
 * The pieces it is built from live next door, smallest dependency first:
 *   - `meter-style.mjs`  — SGR colours, box glyphs, width measurement
 *   - `meter-layout.mjs` — column widths and value formatting
 *   - `meter-model.mjs`  — pricing, Tally/Turn, log parsing (no rendering)
 *   - `meter-render.mjs` — state in, lines of text out (no accumulation)
 *
 * What stays here is the part that is neither pure formatting nor pure state: the
 * object that watches a log grow and decides what the frame should contain.
 *
 * COST IS NOT COMPUTED HERE — see `meter-model.mjs`.
 */

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { colorsEnabled } from "../../../ui/color.mjs";
import { ANSI } from "../../../ui/palette.mjs";
import { sanitize, sanitizeSingleLine } from "../../../ui/sanitize.mjs";
import {
  COST_COL,
  MODEL_COL,
  tokenHeadings,
  TURN_NO_PREFIX,
} from "./meter-layout.mjs";
import {
  isSettledStopReason,
  labelFor,
  ModelIndex,
  priceCall,
  pricingUsage,
  promptText,
  Tally,
  Turn,
} from "./meter-model.mjs";
import {
  agentPaneWorthShowing,
  renderAgentPane,
  renderBadges,
  renderCorrectedTurnRow,
  renderCreditNotice,
  renderFooter,
  renderTurnRow,
  rule,
} from "./meter-render.mjs";
import {
  ACCENT,
  applyMeterStyle,
  B,
  BL,
  BR,
  clip,
  COLOR,
  D,
  GHOST,
  H,
  PALETTE,
  R,
  sgr,
  SPIN,
  TL,
  TR,
  V,
  vislen,
} from "./meter-style.mjs";
import { createBackgroundRefresh, createRecordReader, PRICE_SERVED_MODEL } from "./meter-hooks.mjs";
import { attributedModel, isSyntheticModel, proUltrafastPinModel, transcriptRequestedModel, transcriptServedModel, usageWeight } from "./report.mjs";

/** Default footer keys; callers that offer more nav pass their own. */
const DEFAULT_KEY_HINT = "← agents · q quit";
const MAX_CALL_ID_LEN = 256;
// Hash oversized IDs so long shared IDs deduplicate without retaining unbounded keys.
const safeCallId = (v) => (typeof v !== "string" || !v ? ""
  : v.length <= MAX_CALL_ID_LEN ? `id:${v}` : `sha256:${createHash("sha256").update(v).digest("hex")}`);

// ── dashboard ────────────────────────────────────────────────────────────────

class Dashboard {
  constructor(filePath, index, {
    fullscreen = true, stream = process.stdout, agentLabel = "", keyHint = DEFAULT_KEY_HINT,
    sessionLabel = "", harnessName = "", creditIndicator = null,
  } = {}) {
    this.index = index;
    this.stream = stream;
    this.fullscreen = fullscreen && COLOR;
    this.turns = [];
    this.cur = null;
    // message.id -> { turn, priced, weight, bucket }, so a later record for the
    // same call can back out the earlier all-zero payload.
    this.seen = new Map();
    this.totals = new Map();     // bucket key -> Tally, insertion-ordered
    this.bucketCounts = new Map(); // bucket key -> call count, avoids float residue keeping empty rows
    this.colors = new Map();
    this.title = harnessName ? `  ✦  ${harnessName} · Live Cost Meter  ` : Dashboard.TITLE;
    this.session = sessionLabel || (filePath ? path.basename(filePath, ".jsonl").slice(0, 8) : "········");
    this.agentLabel = agentLabel;
    this.keyHint = keyHint;
    this.creditIndicator = creditIndicator;
    this.armed = filePath == null;
    this.tick = 0;
    // Live agents pane: a snapshot the caller refreshes, plus which row the
    // pane's own cursor is on and whether the pane has keyboard focus. Null
    // until a caller supplies agents, so a single-log meter draws no pane.
    // Shared object rather than meter-owned state because the keys that move
    // this cursor are read outside the meter — see `agentPane` in usage-live.
    this.agents = null;
    // Sibling-agent spend for the footer's attribution rows, refreshed by the
    // caller: { count, calls, cost }. Null until someone supplies it, so a
    // single-log meter keeps its plain TOTAL row.
    this.peers = null;
  }

  /** Forget the current session — used when following a newer log. */
  reset() {
    this.turns = [];
    this.cur = null;
    this.seen = new Map();
    // Sibling spend describes the session we just dropped, and the next refresh
    // is up to `peersMs` away — leaving it would attribute the old session's
    // subagent cost to the new one for that window. Same for the agents pane:
    // its rows name the previous session's subagents.
    this.peers = null;
    if (this.agents) {
      this.agents.list = [];
      // Drop focus with the rows: an empty pane draws nothing, so leaving it
      // focused would hand the keys to an invisible cursor.
      this.agents.focused = false;
      this.agents.index = 0;
    }
    this.totals = new Map();
    this.bucketCounts = new Map();
    // Also the model index: its `unpriced` set drives the footer's "unpriced
    // (excluded)" line, so a model only the OLD session used would keep being
    // listed against a new session that never saw it. Colours too, so the new
    // session's models are assigned from the top of the palette.
    this.index = new ModelIndex();
    this.colors = new Map();
  }

  /** Re-tally the same session (a call's served model became known), keeping the pane and peers. */
  replay() {
    const { agents: pane, peers } = this;
    const saved = pane && { list: pane.list, index: pane.index, focused: pane.focused };
    this.reset();
    this.peers = peers;
    if (saved) Object.assign(pane, saved);
  }

  color(key) {
    if (!this.colors.has(key)) {
      this.colors.set(key, sgr(PALETTE[this.colors.size % PALETTE.length]));
    }
    return this.colors.get(key);
  }

  feed(rec) {
    if (rec.type === "user") {
      const p = promptText(rec);
      if (p == null) return;
      if (this.cur) {
        this.cur.done = true;
        this.cur.pendingRequests.clear();
      }
      this.cur = new Turn(this.turns.length + 1, p);
      this.turns.push(this.cur);
      return;
    }
    if (rec.type !== "assistant" || !this.cur) return;
    const msg = rec.message ?? {};
    // Track settledness BEFORE the usage gate: the record that carries
    // `stop_reason: end_turn` is often a content-block record with no usage at
    // all, so gating on usage first means an idle session never registers as
    // settled and the spinner keeps turning.
    if (Object.hasOwn(msg, "stop_reason")) {
      this.cur.settled = isSettledStopReason(msg.stop_reason);
    }
    const served = transcriptServedModel(rec, msg);
    // `<synthetic>` is Claude Code's placeholder for a turn that never reached
    // the API (interrupt, local command). It carries an all-zero payload, so
    // tracking it as a model only buys a phantom footer row, a palette colour
    // and a spurious "unpriced (excluded)" entry.
    if (isSyntheticModel(served)) return;
    const callId = safeCallId(msg.id) || safeCallId(rec.requestId) || safeCallId(rec.uuid);
    const rawUsage = rec.usage || msg.usage;
    const hasUsage = Boolean(rawUsage);
    const request = this.cur.requestFor(callId, transcriptRequestedModel(rec.requestedModel), hasUsage || this.seen.has(callId));
    if (!hasUsage && !(request && this.seen.has(callId))) return;
    const u = rawUsage ?? {};

    // Split blocks share a message ID; without one, scope the usage signature
    // to the turn so identical calls in different turns don't collide.
    const key = callId
      || `t${this.cur.no}:${[
        u.input_tokens,
        u.cache_read_input_tokens,
        u.cache_creation_input_tokens,
        u.output_tokens,
      ].join(":")}`;
    const prev = this.seen.get(key);
    const weight = usageWeight(u);
    const requestedModel = request || prev?.requestedModel;
    const richer = !prev || weight > prev.weight;
    if (!richer && requestedModel === prev.requestedModel) return;
    const servedModel = richer ? served : prev.servedModel;
    const usage = richer ? pricingUsage(u) : prev.usage;
    const priceServedModel = richer ? rec[PRICE_SERVED_MODEL] === true : prev.priceServedModel;
    const recordModel = richer ? attributedModel(rec, msg) : prev.recordModel;
    const pin = priceServedModel ? servedModel : proUltrafastPinModel(servedModel, requestedModel);
    // Sanitized here, at the boundary: badges, footer rows and unpriced IDs reach the terminal.
    const model = sanitizeSingleLine(!priceServedModel && pin === servedModel ? recordModel : pin) || "unknown";
    const priced = priceCall(model, usage, requestedModel);
    const call = { model, servedModel, requestedModel, priceServedModel, recordModel, usage, priced, weight: richer ? weight : prev.weight };
    const target = prev ? prev.turn : this.cur;
    const bucket = this.index.bucket(model, priced);
    if (!this.totals.has(bucket)) this.totals.set(bucket, new Tally());
    this.bucketCounts.set(bucket, (this.bucketCounts.get(bucket) ?? 0) + 1);
    target.track(bucket, priced, 1);
    this.index.track(model, priced, 1);
    if (prev) {
      target.tally.remove(prev.priced);
      this.totals.get(prev.bucket)?.remove(prev.priced);
      const left = (this.bucketCounts.get(prev.bucket) ?? 1) - 1;
      if (left > 0) this.bucketCounts.set(prev.bucket, left);
      else { this.bucketCounts.delete(prev.bucket); this.totals.delete(prev.bucket); }
      target.track(prev.bucket, prev.priced, -1);
      this.index.track(prev.model, prev.priced, -1);
    } else target.calls += 1;
    this.totals.get(bucket).add(priced);
    target.tally.add(priced);
    this.seen.set(key, { ...call, turn: target, bucket });
    if (prev) return target;
  }

  /**
   * Column header, built from `TOKEN_COLUMNS` so it cannot drift from the rows.
   *
   * The three prompt buckets are DISJOINT and priced differently, which a single
   * `input` heading hid: Anthropic's `input_tokens` counts only the UNCACHED
   * remainder, so a well-cached Opus turn reads `uncached 100 / cached 11.8M` and
   * looks broken until you know that. See `TOKEN_COLUMNS` for where the names come
   * from.
   */
  static HDR = `${TURN_NO_PREFIX}${"model".padEnd(MODEL_COL)}${tokenHeadings()} ${"cost".padStart(COST_COL)}  prompt`;

  /**
   * Bucket-key -> SGR colour, bound so the renderers can ask without holding a
   * reference to the Dashboard.
   */
  get colorOf() {
    return (key) => this.color(key);
  }

  /**
   * Whether the session is waiting on the model right now.
   *
   * Drives the header: a spinner that never stops reads as "still thinking" and
   * makes a finished session look hung, so the spinner is reserved for a turn
   * that has actually not settled.
   */
  get working() {
    return Boolean(this.cur && !this.cur.finished);
  }

  // Rendering lives in `meter-render.mjs`; these pass the state it needs. Kept as
  // methods because tests and the plain-mode writer call them.

  badges(turn) {
    return renderBadges(turn, this.colorOf);
  }

  turnRow(turn, width) {
    return renderTurnRow(turn, { width, tick: this.tick, colorOf: this.colorOf });
  }

  agentPane(width) {
    return renderAgentPane(this.agents, width);
  }

  footer(width) {
    return renderFooter({
      totals: this.totals,
      unpriced: this.index.unpriced,
      peers: this.peers,
      agentLabel: this.agentLabel,
      colorOf: this.colorOf,
      width,
      creditIndicator: this.creditIndicator,
    });
  }

  draw() {
    if (!this.fullscreen) return;
    const cols = this.stream.columns || 100;
    // Never exceed the real pane width: forcing a floor above it wraps every
    // line and destroys the frame. 60 is where the fixed columns themselves
    // stop fitting; below that the rows are truncated but the frame holds.
    const w = Math.min(cols, 132);
    const rows = Math.max(14, this.stream.rows || 24);
    const inner = w - 2;
    const out = [`${ANSI.homeCursor}${ANSI.clearScreen}`];
    const title = clip(this.title, inner);
    const n = this.turns.length;
    const agentPart = this.agentLabel
      ? `   ·   ${sanitize(this.agentLabel).replace(/\s+/g, " ").trim()}`
      : "";
    // "live" was constant, so it told you the meter was running but never
    // whether anything WAS. Say what the session is doing: spin only while a
    // turn is genuinely unsettled, and name the idle case outright so a finished
    // session doesn't look like it hung mid-request.
    const state = this.failure ? "⚠ couldn't read this session's log" : this.working
      ? `${SPIN[this.tick % SPIN.length]} working`
      : (n === 0 ? "idle · no turns yet" : "idle · waiting for your next prompt");
    const meta = clip(
      this.armed
        ? `  ${SPIN[this.tick % SPIN.length]} waiting for first prompt`
        : `  session ${this.session}…${agentPart}   ·   ${n} turn${n === 1 ? "" : "s"}   ·   ${state}`,
      inner,
    );
    out.push(`${ACCENT}${TL}${H.repeat(inner)}${TR}${R}`);
    out.push(`${ACCENT}${V}${R}${B}${title}${R}${" ".repeat(Math.max(0, inner - vislen(title)))}${ACCENT}${V}${R}`);
    out.push(`${ACCENT}${V}${R}${GHOST}${meta}${R}${" ".repeat(Math.max(0, inner - vislen(meta)))}${ACCENT}${V}${R}`);
    out.push(`${ACCENT}${BL}${H.repeat(inner)}${BR}${R}`);
    out.push(`${D}${clip(Dashboard.HDR, w)}${R}`);

    const pane = this.agentPane(w);
    // Rule BETWEEN the pane and the per-model footer, so the agent rows read as
    // their own block instead of running into the cost breakdown. The rule above
    // the pane comes from the turn-table separator below.
    const foot = pane.length
      ? [...pane, rule(w), ...this.footer(w)]
      : this.footer(w);
    if (!this.armed) {
      foot.push(`${GHOST}${clip(`  ${this.keyHint}`, w - 2)}${R}`);
    }
    const avail = Math.max(3, rows - (out.length + foot.length + 3));
    const visible = this.turns.slice(-avail);
    if (this.turns.length > avail) out.push(`${D}  ⋮ (${this.turns.length - avail} earlier turns)${R}`);
    if (this.armed) {
      out.push(GHOST + clip("  send a prompt on the left — the meter will lock onto that session", w - 2) + R);
    }
    for (const t of visible) out.push(this.turnRow(t, w));
    for (let i = out.length + foot.length + 2; i < rows; i += 1) out.push("");
    out.push(rule(w));
    out.push(...foot);
    this.stream.write(out.join("\n"));
  }

  /**
   * Usable width for plain (scrolling) output.
   *
   * Same rule as draw(): never exceed the real terminal, because a fixed width
   * wider than the pane wraps every line. Falls back to 100 when stdout isn't a
   * TTY (piped to a file or a test).
   */
  static plainWidth(stream = process.stdout) {
    return Math.min(stream.columns || 100, 132);
  }

  plainBanner() {
    const w = Dashboard.plainWidth(this.stream) - 2;
    const write = (line) => this.stream.write(`${line}\n`);
    write(`${ACCENT}${TL}${H.repeat(w)}${TR}${R}`);
    const t = this.title;
    write(`${ACCENT}${V}${R}${B}${t}${R}${" ".repeat(Math.max(0, w - vislen(t)))}${ACCENT}${V}${R}`);
    write(`${ACCENT}${BL}${H.repeat(w)}${BR}${R}`);
    write(`${D}${clip(Dashboard.HDR, Dashboard.plainWidth(this.stream))}${R}`);
    for (const ln of renderCreditNotice(this.creditIndicator, Dashboard.plainWidth(this.stream))) write(ln);
  }
}

Dashboard.TITLE = "  ✦  Claude Code · Live Cost Meter  ";

/**
 * Read whole lines appended since `pos`.
 *
 * Returns `[lines, nextPos, truncated]`. A file SHORTER than `pos` was replaced
 * or rewritten, not appended to: keeping the old offset would skip everything
 * written before it and silently lose the head of the new content, so report the
 * truncation and restart from 0.
 */
async function readLines(fd, pos) {
  const { size } = await fd.stat();
  if (size < pos) return [[], 0, true];
  if (size === pos) return [[], pos, false];
  const buf = Buffer.alloc(size - pos);
  await fd.read(buf, 0, buf.length, pos);
  const chunk = buf.toString("utf8");
  const lastNl = chunk.lastIndexOf("\n");
  // A partial trailing line: leave `pos` alone and pick it up next poll.
  if (lastNl === -1) return [[], pos, false];
  return [
    chunk.slice(0, lastNl).split("\n").filter(Boolean),
    pos + Buffer.byteLength(chunk.slice(0, lastNl + 1)),
    false,
  ];
}

// ── tailing a log ────────────────────────────────────────────────────────────

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Replace a pane's agent list, keeping the cursor on the SAME agent.
 *
 * The list grows while you read it — that is the point of a live pane — and
 * subagents are appended, so a positional cursor would stay put while the row
 * under it changed identity. Pressing Enter would then track whatever had
 * shifted into that slot. Re-find the id instead, and only fall back to a
 * clamped position when that agent is genuinely gone.
 *
 * @param {{ list: any[], index: number } | null} pane
 * @param {any[]} agents
 */
export function syncAgentPane(pane, agents) {
  if (!pane || !Array.isArray(agents)) return;
  const prevId = pane.list?.[pane.index]?.id;
  pane.list = agents;
  // Focus cannot outlive the pane being on screen. A subagent log that vanishes
  // (or a session switch, which empties the list) hides the pane while leaving
  // `focused` set — so when the next subagent spawned, the pane silently owned
  // ↑/↓/Enter/Esc without the user ever pressing Tab, and the turn table's keys
  // stopped working for no visible reason.
  if (!agentPaneWorthShowing(agents)) {
    pane.focused = false;
  }
  if (agents.length === 0) {
    pane.index = 0;
    return;
  }
  const found = prevId ? agents.findIndex((a) => a.id === prevId) : -1;
  pane.index = found >= 0
    ? found
    : Math.max(0, Math.min(pane.index | 0, agents.length - 1));
}

/**
 * Tail one session log with the live cost-meter UI.
 *
 * @param {{
 *   filePath: string,
 *   plain?: boolean,
 *   fromStart?: boolean,
 *   follow?: boolean,
 *   pollMs?: number,
 *   stream?: NodeJS.WritableStream,
 *   signal?: AbortSignal,
 *   sleep?: (ms: number) => Promise<void>,
 *   agentLabel?: string,
 *   readPeers?: () => Promise<{ count: number, calls: number, cost: number } | null>,
 *   peersMs?: number,
 *   agentPane?: { list: any[], index: number, focused: boolean, trackingId: string } | null,
 *   readAgents?: () => Promise<any[]>,
 *   onReady?: (db: Dashboard) => void,
 *   translate?: (filePath: string) => (record: any) => any[],
 *   sessionLabel?: string,
 *   refreshServed?: () => Promise<boolean>,
 *   servedMs?: number,
 *   harnessName?: string,
 * }} opts
 */
export async function runUsageMeter({
  filePath,
  plain = false,
  fromStart = true,
  follow = true,
  pollMs = 250,
  stream = process.stdout,
  signal,
  sleep = defaultSleep,
  agentLabel = "",
  readPeers,
  peersMs = 2000,
  keyHint,
  agentPane = null,
  readAgents,
  onReady,
  translate,
  sessionLabel = "",
  refreshServed,
  servedMs = 10_000,
  harnessName = "",
  creditIndicator = null, readCreditIndicator, creditTimeoutMs = 5_000,
} = {}) {
  if (!filePath) {
    throw new Error("filePath is required");
  }
  // Fullscreen redraw needs colour SGR + cursor addressing. On a TTY with
  // NO_COLOR / TERM=dumb, `Dashboard.fullscreen` would be false and `draw()`
  // would no-op — leaving a blank screen. Fall back to plain scrolling output.
  const colorOn = Boolean(colorsEnabled(stream) && !plain);
  applyMeterStyle(colorOn);
  const usePlain = plain || !colorOn;

  const db = new Dashboard(filePath, new ModelIndex(), {
    fullscreen: !usePlain, stream, agentLabel, sessionLabel, harnessName, creditIndicator,
    ...(keyHint ? { keyHint } : {}),
  });
  const reader = createRecordReader(translate && (() => translate(filePath)), { onFailure: (error) => { db.failure = error; } });
  // Caller-owned so the keys that move the pane cursor (read outside the meter)
  // and the rows the meter draws are the same object — no state to sync.
  if (agentPane && !usePlain) db.agents = agentPane;
  // Let the caller repaint on demand. Without it, a keypress that only moves the
  // pane cursor would not show until the next poll — up to pollMs of apparent
  // dead keyboard. Guarded so a throwing callback can't kill the meter.
  if (typeof onReady === "function") {
    try {
      onReady(db);
    } catch {
      /* a caller that can't take the handle just gets poll-rate repaints */
    }
  }

  if (usePlain) {
    db.plainBanner();
  } else {
    // Alternate screen: the meter repaints the whole frame every poll, and on
    // the normal buffer each of those frames scrolls into history — a few
    // seconds of tailing added ~1000 lines of scrollback and the pane became an
    // endless canvas of stale frames. Here the repaints stay in one screen and
    // exiting restores the shell exactly as it was.
    stream.write(`${ANSI.enterAltScreen}${ANSI.hideCursor}`);
  }

  let restored = false;
  let lastPlainCredit = creditIndicator ? `${creditIndicator.standing}:${creditIndicator.limit}` : "";
  const flushPlainCredit = (credit) => {
    const key = credit ? `${credit.standing}:${credit.limit}` : "";
    if (!usePlain || key === lastPlainCredit) return;
    lastPlainCredit = key;
    for (const ln of renderCreditNotice(credit, Dashboard.plainWidth(stream))) stream.write(`${ln}\n`);
  };
  const restore = () => {
    if (restored || usePlain) return;
    restored = true;
    stream.write(`${ANSI.showCursor}${ANSI.exitAltScreen}`);
  };
  // 130 = the conventional "killed by SIGINT" status (128 + SIGINT). The live
  // meter's key watcher exits 130 for a Ctrl+C it reads from stdin, and the
  // terminal delivers BOTH a signal and the 0x03 byte, so exiting 0 here made
  // the status depend on which arrived first.
  const onSigInt = () => {
    restore();
    if (db.creditIndicator) flushPlainCredit(db.creditIndicator);
    stream.write("\n");
    process.exit(130);
  };
  process.on("SIGINT", onSigInt);

  // Sibling spend costs one read per subagent log, so refresh it on its own
  // slow cadence instead of every poll, and never let it block the tail loop.
  let peersAt = 0, peersBusy = false, peersAgain = false;
  const wantAgents = Boolean(agentPane && !usePlain && typeof readAgents === "function");
  const wantCredit = typeof readCreditIndicator === "function";
  const safeRead = (fn, onErr) => (typeof fn === "function" ? Promise.resolve().then(fn).catch(() => onErr) : Promise.resolve(onErr));
  // Both the footer split and the agents pane come from the same listing, so
  // they share one cadence and one in-flight guard.
  const refreshPeers = ({ force = false } = {}) => {
    if (peersBusy) { if (force) peersAgain = true; return; }
    if (force) peersAt = 0;
    if (typeof readPeers !== "function" && !wantAgents) return;
    const now = Date.now();
    if (peersAt && now - peersAt < peersMs) return;
    peersBusy = true;
    peersAt = now;
    Promise.all([safeRead(readPeers, undefined), wantAgents ? safeRead(readAgents, undefined) : undefined])
      .then(([peers, agents]) => {
        if (peers !== undefined) db.peers = peers;
        if (Array.isArray(agents)) syncAgentPane(agentPane, agents);
      })
      .catch(() => { /* keep the previous figures */ })
      .finally(() => {
        peersBusy = false;
        if (peersAgain) { peersAgain = false; refreshPeers({ force: true }); }
      });
  };
  // Credit standing polls on its own detached, timeout-bounded promise so a
  // stalled settings/keychain/network read never blocks first frame or peers.
  let creditAt = 0, creditBusy = false, creditSeq = 0, creditTimer = null, closed = false, drawn = false;
  const refreshCredit = () => {
    if (!wantCredit || creditBusy || closed) return;
    const now = Date.now();
    if (creditAt && now - creditAt < peersMs) return;
    creditBusy = true;
    creditAt = now;
    const seq = ++creditSeq;
    const timeout = new Promise((r) => { creditTimer = setTimeout(() => r(undefined), creditTimeoutMs); creditTimer.unref?.(); });
    Promise.race([safeRead(readCreditIndicator, undefined), timeout])
      .then((credit) => {
        if (closed || seq !== creditSeq || credit === undefined) return;
        db.creditIndicator = credit;
        flushPlainCredit(credit);
        if (!usePlain && drawn) db.draw();
      })
      .finally(() => { clearTimeout(creditTimer); creditTimer = null; if (seq === creditSeq) creditBusy = false; });
  };

  // Served models come from the network on their own slow cadence, never awaited
  // here; something new replays the log so those calls price as what ran.
  let replayWanted = false;
  const refreshServedModels = createBackgroundRefresh({ run: refreshServed, everyMs: servedMs, onChange: () => { replayWanted = true; } });

  let fd;
  try {
    fd = await open(filePath, "r");
    let pos = fromStart ? 0 : (await fd.stat()).size;
    let shown = 0;

    // Await once up front so the first frame already carries the split and the
    // agents pane rather than popping them in a beat later.
    if (typeof readPeers === "function" || wantAgents) {
      peersAt = Date.now();
      const [peers, agents] = await Promise.all([safeRead(readPeers, null), wantAgents ? safeRead(readAgents, null) : null]);
      db.peers = peers;
      if (Array.isArray(agents)) syncAgentPane(agentPane, agents);
    }

    for (;;) {
      if (signal?.aborted) break;
      refreshPeers();
      refreshCredit();
      refreshServedModels();
      if (replayWanted) {
        replayWanted = false;
        db.replay(); reader.reset(); pos = 0; // re-tally the same log with the newly known models
        if (usePlain) { shown = 0; stream.write("\n(prices updated)\n"); } // plain output can't redraw: reprint
        refreshPeers({ force: true }); // agents and peers price from the same models
      }
      const [lines, next, truncated] = await readLines(fd, pos);
      pos = next;
      if (truncated) {
        reader.reset();
        // The log was rewritten under us. Everything tallied so far describes
        // content that no longer exists, so start the session over rather than
        // mixing old turns with new ones.
        db.reset();
        shown = 0;
      }
      const corrections = new Set();
      for (const line of lines) {
        try {
          for (const rec of reader.records(JSON.parse(line))) {
            const revised = db.feed(rec);
            if (usePlain && revised?.no <= shown) corrections.add(revised);
          }
        } catch {
          /* torn write */
        }
      }
      if (usePlain) {
        for (const t of corrections) {
          stream.write(`${renderCorrectedTurnRow(t, { width: Dashboard.plainWidth(stream), tick: db.tick, colorOf: db.colorOf })}\n`);
        }
        for (const t of db.turns.slice(shown)) {
          // `finished`, not `done`: the newest turn is settled but not yet
          // superseded, and withholding it prints nothing for completed work.
          if (t.finished || !follow) {
            stream.write(`${db.turnRow(t, Dashboard.plainWidth(stream))}\n`);
            shown += 1;
          }
        }
      } else if (lines.length) { db.draw(); drawn = true; }
      if (!follow) break;
      db.tick += 1;
      if (!usePlain) { db.draw(); drawn = true; }
      await sleep(pollMs);
    }
  } finally {
    closed = true;
    clearTimeout(creditTimer);
    if (fd) await fd.close().catch(() => {});
    process.off("SIGINT", onSigInt);
    restore();
    if (reader.failure) process.stderr.write(`warning: couldn't read this session's log: ${sanitize(reader.failure.message)}\n`);
    if (usePlain) {
      stream.write("\n");
      for (const ln of db.footer(Dashboard.plainWidth(stream))) stream.write(`${ln}\n`);
    }
  }
  return db;
}

// Re-exported so existing importers (usage-live, usage-agent-picker, tests) keep
// working after the split.
export {
  agentPaneWorthShowing,
  applyMeterStyle,
  Dashboard,
  labelFor,
  ModelIndex,
  priceCall,
  sanitize,
};
