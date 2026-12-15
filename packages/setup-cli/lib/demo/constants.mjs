/**
 * Race backstops for the harness-swap runner (`claude-runner.mjs`), shared so
 * both race sides keep the same stall/cap policy.
 */

// Abort a side with no stream activity for this window before its first text
// (stalled upstream, queued model, silent in-stream error) instead of hanging
// the pane. Generous: an agentic turn can run tool calls before its first text.
export const FIRST_TOKEN_TIMEOUT_MS = 120_000;

// Hard cap on a runaway agentic loop or stream; Ctrl-C still cancels sooner.
export const HARD_RUN_CAP_MS = 600_000;
