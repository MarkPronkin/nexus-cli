import type { EngineInterface, Timer } from 'claude-code'
import type { FeedbackPrompt } from '../types'
import type { FeedbackLifecycleState, FeedbackSessionState } from './feedback.mjs'

export type FeedbackHooksDeps<THintAtom, TPromptAtom> = {
  read: {
    ($: EngineInterface, atom: THintAtom): Promise<string>
    ($: EngineInterface, atom: TPromptAtom): Promise<FeedbackPrompt | null>
  }
  update: {
    ($: EngineInterface, atom: THintAtom, fn: (current: string) => string): Promise<void>
    ($: EngineInterface, atom: TPromptAtom, fn: (current: FeedbackPrompt | null) => FeedbackPrompt | null): Promise<void>
  }
  feedbackHint: THintAtom
  feedbackPrompt: TPromptAtom
  readSessionModel: ($: EngineInterface) => Promise<{ model: string; why: string }>
  userKey: (
    $: EngineInterface,
    user: { env?: unknown; apiKeyHelper?: unknown } | null | undefined,
    now: number,
  ) => Promise<{ key: string; helperOutcome: string }>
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
    clear: Timer | null
    pendingTimer: Timer | null
    pendingCommit: Promise<void> | null
    watchStartedAt: number
  }
  stopTimers: () => void
  clearBanner: ($: EngineInterface) => Promise<void>
  refreshHint: ($: EngineInterface) => Promise<void>
  handleAction: ($: EngineInterface, sessionId: string, action: 'good' | 'bad' | 'dismiss') => Promise<void>
  maybeNudge: ($: EngineInterface, event?: unknown) => Promise<void>
  flushPending: ($: EngineInterface) => Promise<void>
  onSessionStart: ($: EngineInterface, options?: { waitForHint?: boolean }) => Promise<void>
  onSessionEnd: ($: EngineInterface, e: { reason?: unknown }) => Promise<void>
  onPromptSubmit: ($: EngineInterface, e?: { text?: unknown }) => Promise<void>
  onTurnComplete: ($: EngineInterface, event?: unknown) => Promise<void>
  onAbovePromptRender: (
    $: EngineInterface,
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
    $: EngineInterface,
    e: TEvent,
    next: (e: TEvent) => TResult,
  ) => Promise<TResult>
}

export function createFeedbackHooks<THintAtom, TPromptAtom>(
  deps: FeedbackHooksDeps<THintAtom, TPromptAtom>,
): FeedbackHooksController
