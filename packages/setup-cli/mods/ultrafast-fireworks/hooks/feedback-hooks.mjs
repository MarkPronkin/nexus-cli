import {
  FEEDBACK_CONFIG_FILE,
  FEEDBACK_ERROR_FLASH_MS,
  FEEDBACK_PROMPT_HINT,
  FEEDBACK_RATED_FLASH_MS,
  FEEDBACK_STATE_FILE,
  FEEDBACK_WATCH_INTERVAL_MS,
  FEEDBACK_WATCH_MAX_MS,
  bumpFeedbackGeneration,
  claimAndPersistFeedbackPrompt,
  feedbackConversationSeen,
  feedbackSessionEnded,
  formatFeedbackSubmitError,
  isCountableFeedbackTurn,
  isFeedbackBannerSuppressed,
  isFeedbackSilencedByEnv,
  isNexusRateCommandActive,
  isWithinRateTipWindow,
  markFsRenameSupported,
  msUntilRateTipWindowEnd,
  newFeedbackLifecycle,
  newFeedbackSession,
  persistModFeedbackRated,
  readModFeedbackSettings,
  readModFeedbackState,
  recordAbovePromptRender,
  resolveFeedbackModelIsAuto,
  shouldClearBannerOnPromptSubmit,
  showsFeedbackPrompt,
  submitFeedbackRating,
} from './feedback.mjs'
import { FIREWORKS_GATEWAY_URL, MOCK_API_KEY, mockOrigin } from './rewards.mjs'
import { isMissingApiCallError } from './session.mjs'

function safeAsync(fn, fallback) {
  try {
    return Promise.resolve(fn()).catch(() => fallback)
  } catch {
    return Promise.resolve(fallback)
  }
}

function sleepWithClock(host, ms) {
  return new Promise(resolve => {
    try {
      host.clock.after(ms, resolve)
    } catch {
      resolve()
    }
  })
}

async function readSessionId(host) {
  try {
    return String((await host.session.id()) ?? '').trim()
  } catch {
    return ''
  }
}

export function createFeedbackHooks({
  isBannerTimerActive = () => false,
  random = Math.random,
} = {}) {
  const state = {
    feedback: newFeedbackSession(random),
    lifecycle: newFeedbackLifecycle(),
    checking: false,
    submitting: false,
    account: {},
    watch: null,
    watchPending: null,
    clear: null,
    tipExpiry: null,
    tipExpiryPending: null,
    pendingTimer: null,
    pendingCommit: null,
    watchStartedAt: 0,
  }
  let fsRenameSupport = null

  function feedbackFs(host) {
    const fs = host.fs
    if (!fs || typeof fs !== 'object') return fs
    if (fsRenameSupport === false) {
      return { ...fs, rename: undefined }
    }
    if (fsRenameSupport === true) {
      markFsRenameSupported(fs, true)
      return fs
    }
    if (typeof fs.rename !== 'function') return fs
    return {
      ...fs,
      async rename(from, to) {
        try {
          const result = await fs.rename(from, to)
          fsRenameSupport = true
          return result
        } catch (error) {
          fsRenameSupport = !isMissingApiCallError(error, 'rename')
          throw error
        }
      },
    }
  }

  function stopTimers() {
    state.watch?.cancel()
    state.watch = null
    state.watchPending = null
    state.clear?.cancel()
    state.clear = null
    state.tipExpiry?.cancel()
    state.tipExpiry = null
    state.tipExpiryPending = null
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    state.watchStartedAt = 0
  }

  async function clearBanner(host) {
    stopTimers()
    state.lifecycle.activePromptId = 0
    state.lifecycle.renderedPromptId = 0
    try {
      if (await host.readPrompt()) {
        await host.writePrompt(null)
      }
    } catch {}
  }

  async function clearActiveTip(host, expectedSessionId, generation) {
    if (state.lifecycle.generation !== generation) return
    try {
      const active = await host.readPrompt()
      if (state.lifecycle.generation !== generation) return
      if (active?.status !== 'tip' || active.sessionId !== expectedSessionId) return
      stopTimers()
      state.lifecycle.activePromptId = 0
      state.lifecycle.renderedPromptId = 0
      await host.writePrompt(null)
    } catch {}
  }

  async function clearOrphanedTip(host, expectedPrompt) {
    try {
      const active = await host.readPrompt()
      if (
        active?.status !== 'tip'
        || active.sessionId !== expectedPrompt.sessionId
        || active.tipWindowDay !== expectedPrompt.tipWindowDay
        || active.tipWindowHour !== expectedPrompt.tipWindowHour
      ) {
        return
      }
      await host.writePrompt(null)
    } catch {}
  }

  async function setHint(host, nextHint) {
    try {
      if ((await host.readHint()) !== nextHint) {
        await host.writeHint(nextHint)
      }
    } catch {}
  }

  async function resolveEligibility(host) {
    if ((await host.env.nexusTest()) === '1') return null
    const entrypoint = await host.env.entrypoint()
    if (!showsFeedbackPrompt(entrypoint)) return null
    const env = {
      NEXUS_RATINGS: await host.env.ratings(),
      NEXUS_RATE_REMINDER: await host.env.rateReminder(),
      NEXUS_FEEDBACK_COOLDOWN_MIN: await host.env.cooldownMin(),
      ANTHROPIC_MODEL: await host.env.anthropicModel(),
    }
    if (isFeedbackSilencedByEnv(env)) return null
    const home = (await host.env.home()) || (await host.env.userProfile())
    if (!home) return null
    const settings = await readModFeedbackSettings(host.fs, `${home}/${FEEDBACK_CONFIG_FILE}`)
    const { model, why } = await host.readSessionModel()
    const [user, project, localSettings, claudeConfigDir, cwd, root] = await Promise.all([
      safeAsync(() => host.settings.readUser(), null),
      safeAsync(() => host.settings.readProject(), null),
      safeAsync(() => host.settings.readLocal(), null),
      safeAsync(() => host.env.claudeConfigDir(), ''),
      safeAsync(() => host.session.cwd(), ''),
      safeAsync(() => host.session.root(), ''),
    ])
    const userSettingsModel = typeof user?.model === 'string' ? user.model : ''
    const userEnv = user?.env
    const userEnvModel = typeof userEnv?.ANTHROPIC_MODEL === 'string' ? userEnv.ANTHROPIC_MODEL : ''
    const isAuto = resolveFeedbackModelIsAuto({
      model,
      why,
      userSettingsModel,
      envModel: env.ANTHROPIC_MODEL || userEnvModel,
    })
    const allowRateCommand = await isNexusRateCommandActive({
      fs: host.fs,
      userSettings: user,
      projectSettings: project,
      localSettings,
      home,
      claudeConfigDir: claudeConfigDir ?? '',
      cwd: typeof cwd === 'string' ? cwd : '',
      root: typeof root === 'string' ? root : '',
    })
    return { home, env, settings, isAuto, allowRateCommand }
  }

  async function refreshHint(host) {
    const generation = state.lifecycle.generation
    try {
      const eligible = await resolveEligibility(host)
      if (state.lifecycle.generation !== generation) return
      state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
      await setHint(
        host,
        eligible?.isAuto && eligible.settings.enabled && eligible.allowRateCommand ? FEEDBACK_PROMPT_HINT : '',
      )
    } catch {}
  }

  function watchPrompt(
    host,
    home,
    sessionId,
    startedAt,
    generation,
    { watchRatings = true, tipWindow = null } = {},
  ) {
    stopTimers()
    state.watchStartedAt = startedAt
    const isTip = Boolean(tipWindow)
    if (isTip) {
      const scheduleTipExpiry = (currentNow) => {
        if (state.lifecycle.generation !== generation) return
        const remainingMs = msUntilRateTipWindowEnd(currentNow, tipWindow.day, tipWindow.hour)
        if (remainingMs <= 0) {
          void clearActiveTip(host, sessionId, generation)
          return
        }
        state.tipExpiry?.cancel()
        let expiryTimer
        let expiryTask
        expiryTimer = host.clock.after(remainingMs, () => {
          if (state.tipExpiry !== expiryTimer || state.lifecycle.generation !== generation) return
          state.tipExpiry = null
          expiryTask = (async () => {
            try {
              const now = await host.clock.now()
              if (state.lifecycle.generation !== generation) return
              if (!isWithinRateTipWindow(now, tipWindow.day, tipWindow.hour)) {
                await clearActiveTip(host, sessionId, generation)
                return
              }
              scheduleTipExpiry(now)
            } catch {
              await clearActiveTip(host, sessionId, generation)
            }
          })().finally(() => {
            if (state.tipExpiryPending === expiryTask) state.tipExpiryPending = null
          })
          state.tipExpiryPending = expiryTask
        })
        state.tipExpiry = expiryTimer
      }
      scheduleTipExpiry(startedAt)
    }

    let timer
    timer = host.clock.every(FEEDBACK_WATCH_INTERVAL_MS, () => {
      if (state.watch !== timer || state.watchPending) return
      const tick = (async () => {
        try {
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          const now = await host.clock.now()
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          if (isTip) {
            if (!isWithinRateTipWindow(now, tipWindow.day, tipWindow.hour)) {
              await clearActiveTip(host, sessionId, generation)
              return
            }
          } else if (now - state.watchStartedAt >= FEEDBACK_WATCH_MAX_MS) {
            stopTimers()
            return
          }
          const cfg = await readModFeedbackSettings(host.fs, `${home}/${FEEDBACK_CONFIG_FILE}`)
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          if (!cfg.enabled) {
            if (isTip) {
              await clearActiveTip(host, sessionId, generation)
            } else {
              await clearBanner(host)
            }
            if (state.lifecycle.generation === generation) {
              await setHint(host, '')
            }
            return
          }
          if (isTip) {
            const afterCfgNow = await host.clock.now()
            if (state.lifecycle.generation !== generation || state.watch !== timer) {
              timer.cancel()
              return
            }
            if (!isWithinRateTipWindow(afterCfgNow, tipWindow.day, tipWindow.hour)) {
              await clearActiveTip(host, sessionId, generation)
              return
            }
          }
          if (!watchRatings) return
          const feedbackState = await readModFeedbackState(host.fs, `${home}/${FEEDBACK_STATE_FILE}`)
          if (state.lifecycle.generation !== generation || state.watch !== timer) {
            timer.cancel()
            return
          }
          const entry = feedbackState.sessions[sessionId]
          if (entry && entry.ratedAt >= state.watchStartedAt) {
            stopTimers()
            const active = await host.readPrompt()
            if (active?.sessionId !== sessionId || state.lifecycle.generation !== generation) return
            const rated = { sessionId, status: 'rated', grade: entry.grade }
            await host.writePrompt(rated)
            state.clear = host.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
              void clearBanner(host)
            })
          }
        } catch {}
      })().finally(() => {
        if (state.watchPending === tick) state.watchPending = null
      })
      state.watchPending = tick
    })
    state.watch = timer
  }

  async function handleAction(host, sessionId, action) {
    if (action === 'dismiss') {
      await clearBanner(host)
      return
    }
    if (state.submitting) return
    const generation = state.lifecycle.generation
    state.submitting = true
    stopTimers()
    try {
      const submitting = { sessionId, status: 'submitting', grade: action }
      await host.writePrompt(submitting)
      const now = await host.clock.now()
      const home = (await host.env.home()) || (await host.env.userProfile())
      const mock = mockOrigin(await host.env.mockUrl())
      let key = ''
      let gatewayUrl = FIREWORKS_GATEWAY_URL
      if (mock) {
        key = MOCK_API_KEY
        gatewayUrl = mock
      } else {
        // Resolve rating keys strictly from user settings / Nexus's apiKeyHelper
        // and pin submissions to api.fireworks.ai, never reading keys or gateway
        // URLs from $.env (which can include repository-controlled project settings).
        const user = await safeAsync(() => host.settings.readUser(), null)
        const resolved = await host.userKey(user, now)
        key = typeof resolved === 'string' ? resolved.trim() : String(resolved?.key ?? '').trim()
      }
      const result = await submitFeedbackRating({
        fetch: (url, init) => host.http.fetch(url, init),
        key,
        sessionId,
        grade: action,
        gatewayUrl,
        allowLoopback: Boolean(mock),
        now,
        clock: () => host.clock.now(),
        cache: state.account,
        after: (ms, fn) => host.clock.after(ms, fn),
      })
      if (result.ok) {
        if (home) {
          try {
            await persistModFeedbackRated({
              fs: feedbackFs(host),
              home,
              sessionId,
              grade: action,
              now,
              clock: () => host.clock.now(),
              sleep: ms => sleepWithClock(host, ms),
            })
          } catch {}
        }
        if (state.lifecycle.generation !== generation) return
        const active = await host.readPrompt()
        if (active?.sessionId !== sessionId) return
        const rated = { sessionId, status: 'rated', grade: action }
        await host.writePrompt(rated)
        state.clear = host.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
          void clearBanner(host)
        })
        return
      }
      if (state.lifecycle.generation !== generation) return
      const active = await host.readPrompt()
      if (active?.sessionId !== sessionId) return
      const failed = {
        sessionId,
        status: 'error',
        message: formatFeedbackSubmitError(result, {
          allowRateCommand: !state.lifecycle.customRateOverride,
        }),
      }
      await host.writePrompt(failed)
      state.clear = host.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
        void clearBanner(host)
      })
    } catch {
      try {
        if (state.lifecycle.generation !== generation) return
        const active = await host.readPrompt()
        if (active?.sessionId !== sessionId) return
        const failed = {
          sessionId,
          status: 'error',
          message: formatFeedbackSubmitError(null, {
            allowRateCommand: !state.lifecycle.customRateOverride,
          }),
        }
        await host.writePrompt(failed)
        state.clear = host.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
          void clearBanner(host)
        })
      } catch {}
    } finally {
      state.submitting = false
    }
  }

  async function publishClaimed(host, pending) {
    if (state.lifecycle.generation !== pending.generation) return
    try {
      const currentStatus = (await host.readPrompt())?.status
      if (currentStatus === 'remind' || currentStatus === 'tip') return
    } catch {}

    const outcome = await claimAndPersistFeedbackPrompt({
      fs: feedbackFs(host),
      home: pending.home,
      env: pending.env,
      conversation: pending.conversation,
      generation: pending.generation,
      lifecycle: state.lifecycle,
      session: state.feedback,
      checkStartedAt: pending.checkStartedAt,
      settingsEnabledAtStart: pending.settingsEnabledAtStart,
      allowRateCommand: pending.allowRateCommand,
      readSessionId: () => readSessionId(host),
      publishTip: async (tipClaim, { isEnabled }) => {
        if (state.lifecycle.generation !== pending.generation) {
          return { published: false, settingsEnabled: tipClaim.settingsEnabled, now: tipClaim.now }
        }
        const liveId = await readSessionId(host)
        if (!liveId || liveId !== pending.conversation || state.lifecycle.generation !== pending.generation) {
          return { published: false, settingsEnabled: tipClaim.settingsEnabled, now: tipClaim.now }
        }
        const stillEnabled = await isEnabled()
        if (state.lifecycle.generation !== pending.generation) {
          return { published: false, settingsEnabled: stillEnabled, now: tipClaim.now }
        }
        if (!stillEnabled) {
          return { published: false, settingsEnabled: false, now: tipClaim.now }
        }
        const preWriteNow = await host.clock.now()
        if (
          state.lifecycle.generation !== pending.generation
          || !isWithinRateTipWindow(preWriteNow, tipClaim.tipWindowDay, tipClaim.tipWindowHour)
        ) {
          return { published: false, settingsEnabled: true, now: preWriteNow }
        }
        try {
          const currentStatus = (await host.readPrompt())?.status
          if (currentStatus === 'remind' || currentStatus === 'tip') {
            return { published: false, settingsEnabled: true, now: preWriteNow }
          }
        } catch {}

        if (state.lifecycle.generation !== pending.generation) {
          return { published: false, settingsEnabled: true, now: preWriteNow }
        }

        const prompt = {
          sessionId: pending.conversation,
          status: 'tip',
          tipWindowDay: tipClaim.tipWindowDay,
          tipWindowHour: tipClaim.tipWindowHour,
        }
        const prevActivePromptId = state.lifecycle.activePromptId
        const prevRenderedPromptId = state.lifecycle.renderedPromptId
        state.lifecycle.activePromptId += 1
        state.lifecycle.renderedPromptId = 0
        try {
          await host.writePrompt(prompt)
        } catch {
          if (state.lifecycle.generation === pending.generation) {
            state.lifecycle.activePromptId = prevActivePromptId
            state.lifecycle.renderedPromptId = prevRenderedPromptId
          }
          return { published: false, settingsEnabled: true, now: preWriteNow }
        }

        let postWriteEnabled = true
        let postWriteNow = preWriteNow
        let postWriteOk = false
        try {
          if (state.lifecycle.generation === pending.generation) {
            postWriteEnabled = await isEnabled()
            if (state.lifecycle.generation === pending.generation && postWriteEnabled) {
              postWriteNow = await host.clock.now()
              postWriteOk = state.lifecycle.generation === pending.generation
                && isWithinRateTipWindow(postWriteNow, tipClaim.tipWindowDay, tipClaim.tipWindowHour)
            }
          }
        } catch {
          postWriteOk = false
        }
        if (!postWriteOk) {
          if (state.lifecycle.generation === pending.generation) {
            await clearActiveTip(host, pending.conversation, pending.generation)
            if (state.lifecycle.generation === pending.generation) {
              state.lifecycle.activePromptId = prevActivePromptId
              state.lifecycle.renderedPromptId = prevRenderedPromptId
            }
          } else {
            await clearOrphanedTip(host, prompt)
          }
          return { published: false, settingsEnabled: postWriteEnabled, now: postWriteNow }
        }
        return { published: true, settingsEnabled: true, now: postWriteNow }
      },
      now: () => host.clock.now(),
      clock: () => host.clock.now(),
      sleep: ms => sleepWithClock(host, ms),
      random,
    })
    if (state.lifecycle.generation !== pending.generation) return
    if (!outcome.settingsEnabled && pending.settingsEnabledAtStart) {
      await setHint(host, '')
    }
    if (!outcome.persisted || outcome.kind === 'none') return

    if (outcome.kind === 'tip') {
      if (state.lifecycle.generation === pending.generation) {
        watchPrompt(host, pending.home, pending.conversation, outcome.now, pending.generation, {
          watchRatings: false,
          tipWindow: { day: outcome.tipWindowDay, hour: outcome.tipWindowHour },
        })
      }
      return
    }

    const liveSessionId = await readSessionId(host)
    if (!liveSessionId || liveSessionId !== pending.conversation) return
    if (state.lifecycle.generation !== pending.generation) return

    state.lifecycle.activePromptId += 1
    state.lifecycle.renderedPromptId = 0
    const prompt = { sessionId: pending.conversation, status: outcome.kind }
    await host.writePrompt(prompt)
    if (outcome.kind === 'remind' && state.lifecycle.generation === pending.generation) {
      watchPrompt(host, pending.home, pending.conversation, outcome.now, pending.generation, {
        watchRatings: true,
      })
    }
  }

  function schedulePendingCommit(host) {
    if (state.pendingTimer || !state.lifecycle.pendingNudge) return
    state.pendingTimer = host.clock.after(0, () => {
      state.pendingTimer = null
      const commit = flushPending(host).finally(() => {
        if (state.pendingCommit === commit) state.pendingCommit = null
      })
      state.pendingCommit = commit
    })
  }

  async function flushPending(host) {
    if (state.checking) return
    const pending = state.lifecycle.pendingNudge
    if (!pending) return
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) return
    state.lifecycle.pendingNudge = null
    state.checking = true
    try {
      await publishClaimed(host, pending)
    } catch {
      // Keep UI responsive if deferred feedback commit fails.
    } finally {
      state.checking = false
    }
  }

  async function maybeNudge(host, event) {
    if (state.checking) return
    if (!isCountableFeedbackTurn(event)) return
    let generation = state.lifecycle.generation
    state.checking = true
    try {
      const checkStartedAt = await host.clock.now()
      const eligible = await resolveEligibility(host)
      if (state.lifecycle.generation !== generation) return
      if (!eligible || !eligible.isAuto) {
        state.lifecycle.pendingNudge = null
        state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
        await clearBanner(host)
        await setHint(host, '')
        return
      }
      const { home, env, settings, allowRateCommand } = eligible
      state.lifecycle.customRateOverride = !allowRateCommand
      await setHint(host, settings.enabled && allowRateCommand ? FEEDBACK_PROMPT_HINT : '')

      const conversation = await readSessionId(host)
      if (state.lifecycle.generation !== generation) return
      let cleared = false
      if (conversation) {
        if (feedbackConversationSeen(state.feedback, conversation, random)) {
          generation = bumpFeedbackGeneration(state.lifecycle)
          await clearBanner(host)
          cleared = true
          if (state.lifecycle.generation !== generation) return
        }

        state.feedback.autoTurns += 1
        state.feedback.turnsSinceSurvey += 1
      }

      if (!settings.enabled) {
        state.lifecycle.pendingNudge = null
        if (!cleared) await clearBanner(host)
        return
      }
      if (!conversation) return

      try {
        const currentStatus = (await host.readPrompt())?.status
        if (currentStatus === 'remind' || currentStatus === 'tip') return
      } catch {}

      const pending = {
        generation,
        home,
        env,
        conversation,
        checkStartedAt,
        settingsEnabledAtStart: settings.enabled,
        allowRateCommand,
      }
      if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) {
        state.lifecycle.pendingNudge = pending
        return
      }
      state.lifecycle.pendingNudge = null
      await publishClaimed(host, pending)
    } catch {
      // Keep turns uninterrupted if feedback state is unreadable or unwritable.
    } finally {
      state.checking = false
    }
  }

  async function onSessionStart(host, { waitForHint = false } = {}) {
    state.feedback = newFeedbackSession(random)
    bumpFeedbackGeneration(state.lifecycle)
    await clearBanner(host)
    const hint = refreshHint(host).catch(() => {})
    if (waitForHint) await hint
  }

  function onSessionEnd(host, e) {
    if (!feedbackSessionEnded(state.feedback, e?.reason, random)) {
      return Promise.resolve()
    }
    bumpFeedbackGeneration(state.lifecycle)
    return Promise.all([
      clearBanner(host).catch(() => {}),
      refreshHint(host).catch(() => {}),
    ]).then(() => undefined)
  }

  function onPromptSubmit(host, e) {
    state.lifecycle.pendingNudge = null
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    if (state.submitting) {
      return Promise.resolve()
    }
    return safeAsync(() => host.readPrompt(), null)
      .then(current => {
        if (shouldClearBannerOnPromptSubmit(state.lifecycle, {
          text: e?.text,
          promptStatus: current?.status ?? null,
          allowRateCommand: !state.lifecycle.customRateOverride,
        })) {
          return clearBanner(host)
        }
        return undefined
      })
      .catch(() => {})
  }

  function onAbovePromptRender(host, { hasSurvey, isWorking, bannerShowing, promptStatus }) {
    const result = recordAbovePromptRender(state.lifecycle, {
      hasSurvey,
      isWorking,
      bannerShowing,
      promptStatus,
    })
    if (result.shouldCommitPending) {
      schedulePendingCommit(host)
    }
    return {
      ...result,
      customRateOverride: state.lifecycle.customRateOverride,
    }
  }

  async function onPromptHintRender(host, e, next) {
    try {
      const hint = await host.readHint()
      if (!hint || !e?.props || e.props.isWorking || e.props.isDraft) return next(e)
      const existing = e.props.tail
      if (existing != null && typeof existing !== 'string') return next(e)
      const trimmed = typeof existing === 'string' ? existing.trim() : ''
      if (trimmed && trimmed.includes(hint)) return next(e)
      const tail = trimmed ? `${trimmed} · ${hint}` : hint
      return next({ ...e, props: { ...e.props, tail } })
    } catch {
      return next(e)
    }
  }

  return {
    state,
    stopTimers,
    clearBanner,
    refreshHint,
    handleAction,
    maybeNudge,
    flushPending,
    onSessionStart,
    onSessionEnd,
    onPromptSubmit,
    onTurnComplete: maybeNudge,
    onAbovePromptRender,
    onPromptHintRender,
  }
}
