export type FeedbackSettings = {
  enabled: boolean;
  cooldownMinutes: number;
};

export type FeedbackSessionRecord = {
  nudgedAt: number;
  ratedAt: number;
  grade: "" | "good" | "bad";
};

export type RateTipWindowRecord = {
  day: string;
  hour: number;
};

export type FeedbackState = {
  ratedTimestamps: number[];
  consecutiveIgnored: number;
  backoffUntil: number;
  lastRateTipAt: number;
  lastRateTipDay: string;
  rateTipShownDays: string[];
  rateTipWindowDay: string;
  rateTipWindowHour: number | null;
  rateTipWindows: RateTipWindowRecord[];
  sessions: Record<string, FeedbackSessionRecord>;
};

export type FeedbackSessionState = {
  conversationId: string;
  autoTurns: number;
  turnsSinceSurvey: number;
  nextSurveyTurns: number;
};

export type PendingFeedbackNudge = {
  generation: number;
  home: string;
  env: Record<string, string | undefined>;
  conversation: string;
  checkStartedAt: number;
  settingsEnabledAtStart: boolean;
  allowRateCommand: boolean;
};

export type FeedbackLifecycleState = {
  generation: number;
  abovePromptSeen: boolean;
  hasSurvey: boolean;
  isWorking: boolean;
  bannerShowing: boolean;
  activePromptId: number;
  renderedPromptId: number;
  pendingNudge: PendingFeedbackNudge | null;
  customRateOverride: boolean;
};

export type ModFs = {
  read: (path: string) => Promise<string>;
  write: (path: string, data: string, options?: { ifVersion?: number }) => Promise<{ isSet?: boolean; version?: number } | void>;
  stat?: (path: string) => Promise<{ kind: string; size: number; mtimeMs: number; isLink: boolean } | null>;
  rename?: (from: string, to: string) => Promise<void>;
  remove?: (path: string, options?: { ifVersion?: number }) => Promise<unknown>;
  exists?: (path: string) => Promise<boolean>;
};

export const FEEDBACK_CONFIG_FILE: string;
export const MAX_FEEDBACK_CONFIG_BYTES: number;
export const FEEDBACK_STATE_FILE: string;
export const FEEDBACK_STATE_LOCK_FILE: string;
export const FEEDBACK_STATE_LOCK_STALE_MS: number;
export const FEEDBACK_STATE_LOCK_WAIT_MS: number;
export const FEEDBACK_STATE_LOCK_RETRY_MS: number;
export const RATE_COMMAND_MARKER: string;
export const FEEDBACK_BANNER_HEADLINE: string;
export const FEEDBACK_RATE_TIP_HEADLINE: string;
export const FEEDBACK_RATE_TIP_COMPACT: string;
export const FEEDBACK_PROMPT_HINT: string;
export const FEEDBACK_RATED_FLASH_MS: number;
export const FEEDBACK_ERROR_FLASH_MS: number;
export const FEEDBACK_SUBMIT_TIMEOUT_MS: number;
export const FEEDBACK_RENDER_CLOCK_TIMEOUT_MS: number;
export const FEEDBACK_WATCH_INTERVAL_MS: number;
export const FEEDBACK_WATCH_MAX_MS: number;

export function formatFeedbackRatedNotice(grade: unknown): string;
export function formatFeedbackSubmitError(
  result: { reason?: string } | null | undefined,
  options?: { allowRateCommand?: boolean },
): string;
export function showsFeedbackPrompt(entrypoint: unknown): boolean;
export function normalizeFeedbackGatewayUrl(rawUrl: unknown, opts?: { allowLoopback?: boolean }): string;
export function isRatePromptText(text: unknown): boolean;
export function isCountableFeedbackTurn(event: unknown): boolean;

export function normalizeFeedbackSettings(raw: unknown): FeedbackSettings;
export function resolveFeedbackCooldownMinutes(
  settings: unknown,
  env?: Record<string, string | undefined>,
): number;
export function normalizeFeedbackState(raw: unknown): FeedbackState;
export function isFeedbackSilencedByEnv(env?: Record<string, string | undefined>): boolean;
export function pickFeedbackTurnTarget(input?: {
  minTurns?: number;
  maxTurns?: number;
  random?: () => number;
}): number;
export function evaluateActiveFeedbackNudge(input: {
  settings: unknown;
  state: unknown;
  sessionId: string;
  isAutoSession: boolean;
  completedTurns: number;
  now?: number;
  env?: Record<string, string | undefined>;
  minTurns?: number;
  answersPerWindow?: number;
}): { shouldNudge: boolean; reason: string; remainingMs: number };

export function applyActiveFeedbackNudge(
  state: unknown,
  input: {
    sessionId: string;
    now?: number;
    cooldownMinutes?: number;
    ignoreBackoffStreak?: number;
  },
): FeedbackState;

export function applyFeedbackRated(
  state: unknown,
  input: { sessionId: string; grade?: "" | "good" | "bad"; now?: number },
): FeedbackState;

export const DEFAULT_RATE_TIP_WINDOW_START_HOUR: number;
export const DEFAULT_RATE_TIP_WINDOW_END_HOUR: number;
export const DEFAULT_RATE_TIP_MIN_TURNS: number;
export const FEEDBACK_MAX_RETAINED_RATE_TIP_DAYS: number;
export function isValidLocalDayKey(value: unknown): boolean;
export function isValidRateTipWindowHour(hour: unknown): boolean;
export function localDayKeyFromMs(now?: number): string;
export function localHourFromMs(now?: number): number;
export function isWithinRateTipWindow(now: unknown, day: unknown, hour: unknown): boolean;
export function isRateTipPromptActive(
  prompt: { status?: unknown; tipWindowDay?: unknown; tipWindowHour?: unknown } | null | undefined,
  now: unknown,
): boolean;
export function readBoundedClockNow(
  readNow: (() => number | Promise<number>) | undefined,
  options?: {
    timeoutMs?: number;
    after?: (ms: number, fn: () => void) => { cancel?: () => void };
  },
): Promise<number | null>;
export function resolveVisibleFeedbackPrompt<
  TPrompt extends { status?: unknown; tipWindowDay?: unknown; tipWindowHour?: unknown },
>(
  prompt: TPrompt | null | undefined,
  options?: {
    hasSurvey?: boolean;
    isWorking?: boolean;
    bannerShowing?: boolean;
    bannerNow?: number;
    clockNow?: () => number | Promise<number>;
    after?: (ms: number, fn: () => void) => { cancel?: () => void };
    timeoutMs?: number;
  },
): Promise<TPrompt | null>;
export function msUntilRateTipWindowEnd(now: unknown, day: unknown, hour: unknown): number;
export function pickRateTipWindowHour(input?: { random?: () => number }): number;
export function assignDailyRateTipWindow(
  state: unknown,
  input?: {
    now?: number;
    localDay?: string;
    windowHour?: number | null;
    random?: () => number;
  },
): { state: FeedbackState; changed: boolean };

export function evaluateRateTip(input: {
  settings?: unknown;
  state: unknown;
  isAutoSession: boolean;
  completedTurns: number;
  now?: number;
  localDay?: string;
  localHour?: number;
  env?: Record<string, string | undefined>;
  minTurns?: number;
}): { shouldShow: boolean; reason: string; remainingMs: number };

export function applyRateTipShown(
  state: unknown,
  input?: { now?: number; localDay?: string },
): FeedbackState;

export function revertRateTipShown(
  state: unknown,
  input?: {
    dayKey?: string;
    claimedAt?: number;
    prevLastRateTipAt?: number;
    prevRateTipShownDays?: string[];
  },
): { state: FeedbackState; changed: boolean };

export function submitFeedbackRating(input: {
  fetch: (url: string, init?: Record<string, unknown>) => Promise<{ ok?: boolean; status?: number; headers?: unknown }>;
  key: string;
  sessionId: string;
  grade: "good" | "bad";
  gatewayUrl?: string;
  allowLoopback?: boolean;
  now?: number;
  clock?: () => number | Promise<number>;
  cache?: { fingerprint?: string; accountId?: string } | null;
  timeoutMs?: number;
  after?: (ms: number, fn: () => void) => { cancel?: () => void };
  eventId?: string;
}): Promise<{ ok: boolean; status: number; reason?: string }>;

export function newFeedbackSession(random?: () => number): FeedbackSessionState;
export function resetFeedbackSurveyCounter(session: FeedbackSessionState, random?: () => number): void;
export function feedbackConversationSeen(session: FeedbackSessionState, id: unknown, random?: () => number): boolean;
export function feedbackSessionEnded(session: FeedbackSessionState, reason: unknown, random?: () => number): boolean;
export function resolveFeedbackModelIsAuto(input?: {
  model?: string;
  why?: string;
  userSettingsModel?: string;
  envModel?: string;
}): boolean;

export function isModFsNotFoundError(error: unknown): boolean;
export function hasNexusRateHook(settings: unknown): boolean;
export function hasExternalRateHook(settings: unknown): boolean;
export function hasCustomRateCommandFile(
  fs: ModFs,
  rateCommandPath: string,
  options?: { allowManagedMarker?: boolean },
): Promise<boolean>;
export function isNexusRateCommandActive(input?: {
  fs?: ModFs;
  userSettings?: unknown;
  projectSettings?: unknown;
  localSettings?: unknown;
  home?: string;
  claudeConfigDir?: string;
  cwd?: string;
  root?: string;
}): Promise<boolean>;

export function newFeedbackLifecycle(): FeedbackLifecycleState;
export function bumpFeedbackGeneration(lifecycle: FeedbackLifecycleState): number;
export function isFeedbackBannerSuppressed(
  lifecycle: FeedbackLifecycleState,
  options?: { timerActive?: boolean },
): boolean;
export function recordAbovePromptRender(
  lifecycle: FeedbackLifecycleState,
  input?: {
    hasSurvey?: boolean;
    isWorking?: boolean;
    bannerShowing?: boolean;
    promptStatus?: string | null;
  },
): { canDisplayFeedback: boolean; shouldCommitPending: boolean };
export function shouldClearBannerOnPromptSubmit(
  lifecycle: FeedbackLifecycleState,
  input?: {
    text?: unknown;
    promptStatus?: string | null;
    allowRateCommand?: boolean;
  },
): boolean;

export function readModFeedbackSettings(fs: ModFs, configPath: string): Promise<FeedbackSettings>;
export function readModFeedbackState(fs: ModFs, statePath: string): Promise<FeedbackState>;
export function writeModFeedbackStateAtomic(
  fs: ModFs,
  statePath: string,
  nextState: unknown,
  token?: string,
): Promise<boolean>;
export function withModFeedbackStateLock<T>(
  fs: ModFs,
  options: {
    lockPath: string;
    clock?: () => number | Promise<number>;
    sleep?: (ms: number) => Promise<void>;
    staleMs?: number;
    waitMs?: number;
    retryMs?: number;
    token?: string;
  },
  fn: () => Promise<T>,
): Promise<{ ok: boolean; acquired: boolean; value?: T }>;
export function markFsRenameSupported(fs: ModFs | null | undefined, supported: boolean): void;
export function persistModFeedbackRated(input?: {
  fs?: ModFs;
  home?: string;
  sessionId?: string;
  grade?: "" | "good" | "bad";
  now?: number;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<boolean>;
export function claimAndPersistFeedbackPrompt(input?: {
  fs?: ModFs;
  home?: string;
  env?: Record<string, string | undefined>;
  conversation?: string;
  generation?: number;
  lifecycle?: FeedbackLifecycleState;
  session?: FeedbackSessionState;
  checkStartedAt?: number;
  settingsEnabledAtStart?: boolean;
  allowRateCommand?: boolean;
  readSessionId?: () => Promise<string>;
  publishTip?: (
    claim: {
      kind: "tip";
      persisted: true;
      settingsEnabled: boolean;
      now: number;
      tipWindowDay: string;
      tipWindowHour: number;
    },
    controls: { isEnabled: () => Promise<boolean> },
  ) => Promise<{ published: boolean; settingsEnabled?: boolean; now?: number }>;
  now?: () => number | Promise<number>;
  clock?: () => number | Promise<number>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  lockOptions?: { staleMs?: number; waitMs?: number; retryMs?: number };
}): Promise<{
  kind: "none" | "remind" | "tip";
  persisted: boolean;
  published?: boolean;
  settingsEnabled: boolean;
  now: number;
  tipWindowDay?: string;
  tipWindowHour?: number;
  tipReverted?: boolean;
  windowAssigned?: boolean;
  windowWriteFailed?: boolean;
}>;
