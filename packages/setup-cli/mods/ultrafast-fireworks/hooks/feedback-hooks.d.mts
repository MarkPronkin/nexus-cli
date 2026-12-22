import type { Timer } from 'claude-code'
import type { FeedbackPrompt } from '../types'
import type { FeedbackLifecycleState, FeedbackSessionState } from './feedback.mjs'

export type FeedbackHost = {
  readHint: () => Promise<string>
  writeHint: (value: string) => Promise<unknown>
  readPrompt: () => Promise<FeedbackPrompt | null>
  writePrompt: (value: FeedbackPrompt | null) => Promise<unknown>
  readSessionModel: () => Promise<{ model: string; why: string }>
  userKey: (
    user: { env?: unknown; apiKeyHelper?: unknown } | null | undefined,
    now: number,
  ) => Promise<{ key: string; helperOutcome: string }>
  env: {
    nexusTest: () => Promise<string | undefined>
    entrypoint: () => Promise<string | undefined>
    ratings: () => Promise<string | undefined>
    rateReminder: () => Promise<string | undefined>
    cooldownMin: () => Promise<string | undefined>
    anthropicModel: () => Promise<string | undefined>
    home: () => Promise<string | undefined>
    userProfile: () => Promise<string | undefined>
    claudeConfigDir: () => Promise<string | undefined>
    mockUrl: () => Promise<string | undefined>
  }
  fs: {
    read: (path: string) => Promise<string>
    write: (path: string, data: string, options?: { ifVersion?: number }) => Promise<unknown>
    stat?: (path: string) => Promise<unknown>
    rename?: (from: string, to: string) => Promise<unknown>
    remove?: (path: string, options?: { ifVersion?: number }) => Promise<unknown>
    exists?: (path: string) => Promise<boolean>
  }
  session: {
    id: () => Promise<string | undefined>
    cwd: () => Promise<string | undefined>
    root: () => Promise<string | undefined>
  }
  settings: {
    readUser: () => Promise<{ model?: unknown; env?: unknown; apiKeyHelper?: unknown; hooks?: unknown } | null | undefined>
    readProject: () => Promise<{ hooks?: unknown } | null | undefined>
    readLocal: () => Promise<{ hooks?: unknown } | null | undefined>
  }
  clock: {
    now: () => Promise<number>
    after: (ms: number, fn: () => void) => Timer
    every: (ms: number, fn: () => void) => Timer
  }
  http: {
    fetch: (
      url: string,
      init?: {
        method?: string
        headers?: Record<string, string>
        body?: string
        redirect?: 'follow' | 'manual'
      },
    ) => Promise<{ status: number; ok?: boolean; headers?: Record<string, string>; text?: string }>
  }
}

export type FeedbackHooksDeps = {
  isBannerTimerActive?: () => boolean
  random?: () => number
}

export type FeedbackHooksController = {
  state: {
    feedback: FeedbackSessionState
    lifecycle: FeedbackLifecycleState
    checking: boolean
    submitting: boolean
    account: { fingerprint?: string; accountId?: string }
    watch: Timer | null
    watchPending: Promise<void> | null
    clear: Timer | null
    tipExpiry: Timer | null
    tipExpiryPending: Promise<void> | null
    pendingTimer: Timer | null
    pendingCommit: Promise<void> | null
    watchStartedAt: number
  }
  stopTimers: () => void
  clearBanner: (host: FeedbackHost) => Promise<void>
  refreshHint: (host: FeedbackHost) => Promise<void>
  handleAction: (host: FeedbackHost, sessionId: string, action: 'good' | 'bad' | 'dismiss') => Promise<void>
  maybeNudge: (host: FeedbackHost, event?: unknown) => Promise<void>
  flushPending: (host: FeedbackHost) => Promise<void>
  onSessionStart: (host: FeedbackHost, options?: { waitForHint?: boolean }) => Promise<void>
  onSessionEnd: (host: FeedbackHost, e: { reason?: unknown }) => Promise<void>
  onPromptSubmit: (host: FeedbackHost, e?: { text?: unknown }) => Promise<void>
  onTurnComplete: (host: FeedbackHost, event?: unknown) => Promise<void>
  onAbovePromptRender: (
    host: FeedbackHost,
    input: {
      hasSurvey: boolean
      isWorking: boolean
      bannerShowing: boolean
      promptStatus: string | null
    },
  ) => {
    canDisplayFeedback: boolean
    shouldCommitPending: boolean
    customRateOverride: boolean
  }
  onPromptHintRender: <TEvent extends { props: { isWorking?: boolean; isDraft?: boolean; tail?: string } }, TResult>(
    host: Pick<FeedbackHost, 'readHint'>,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => Promise<Awaited<TResult>>
}

export function createFeedbackHooks(
  deps?: FeedbackHooksDeps,
): FeedbackHooksController
