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
  isModFsNotFoundError,
  isNexusRateCommandActive,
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

function modFs($) {
  const fs = {
    read: path => $.fs.read(path),
    write: (path, data, options) => (
      options?.ifVersion !== undefined
        ? $.fs.write(path, data, { ifVersion: options.ifVersion })
        : $.fs.write(path, data)
    ),
  }
  if (typeof $.fs?.stat === 'function') {
    fs.stat = path => $.fs.stat(path).catch(error => (isModFsNotFoundError(error) ? null : Promise.reject(error)))
  }
  if (typeof $.fs?.rename === 'function') {
    fs.rename = (from, to) => $.fs.rename(from, to)
  }
  if (typeof $.fs?.remove === 'function') {
    fs.remove = (path, options) => (
      options?.ifVersion !== undefined
        ? $.fs.remove(path, { ifVersion: options.ifVersion })
        : $.fs.remove(path)
    )
  }
  if (typeof $.fs?.exists === 'function') {
    fs.exists = path => $.fs.exists(path)
  }
  return fs
}

function sleepWithClock($, ms) {
  return new Promise(resolve => {
    try {
      $.clock.after(ms, resolve)
    } catch {
      resolve()
    }
  })
}

async function readSessionId($) {
  try {
    return String((await $.session.id()) ?? '').trim()
  } catch {
    return ''
  }
}

export function createFeedbackHooks({
  read,
  update,
  feedbackHint,
  feedbackPrompt,
  readSessionModel,
  userKey,
  isBannerTimerActive = () => false,
  random = Math.random,
}) {
  const state = {
    feedback: newFeedbackSession(random),
    lifecycle: newFeedbackLifecycle(),
    checking: false,
    submitting: false,
    account: {},
    watch: null,
    clear: null,
    pendingTimer: null,
    pendingCommit: null,
    watchStartedAt: 0,
  }

  function stopTimers() {
    state.watch?.cancel()
    state.watch = null
    state.clear?.cancel()
    state.clear = null
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    state.watchStartedAt = 0
  }

  async function clearBanner($) {
    stopTimers()
    state.lifecycle.activePromptId = 0
    state.lifecycle.renderedPromptId = 0
    try {
      if (await read($, feedbackPrompt)) {
        await update($, feedbackPrompt, () => null)
      }
    } catch {}
  }

  async function setHint($, nextHint) {
    try {
      if ((await read($, feedbackHint)) !== nextHint) {
        await update($, feedbackHint, () => nextHint)
      }
    } catch {}
  }

  async function resolveEligibility($) {
    if ((await $.env.get('NEXUS_TEST')) === '1') return null
    const entrypoint = await $.env.get('CLAUDE_CODE_ENTRYPOINT')
    if (!showsFeedbackPrompt(entrypoint)) return null
    const env = {
      NEXUS_RATINGS: await $.env.get('NEXUS_RATINGS'),
      NEXUS_RATE_REMINDER: await $.env.get('NEXUS_RATE_REMINDER'),
      NEXUS_FEEDBACK_COOLDOWN_MIN: await $.env.get('NEXUS_FEEDBACK_COOLDOWN_MIN'),
      ANTHROPIC_MODEL: await $.env.get('ANTHROPIC_MODEL'),
    }
    if (isFeedbackSilencedByEnv(env)) return null
    const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
    if (!home) return null
    const fs = modFs($)
    const settings = await readModFeedbackSettings(fs, `${home}/${FEEDBACK_CONFIG_FILE}`)
    const { model, why } = await readSessionModel($)
    const [user, project, localSettings, claudeConfigDir, cwd, root] = await Promise.all([
      $.settings.read({ source: 'user' }).catch(() => null),
      $.settings.read({ source: 'project' }).catch(() => null),
      $.settings.read({ source: 'local' }).catch(() => null),
      $.env.get('CLAUDE_CONFIG_DIR').catch(() => ''),
      $.session.cwd().catch(() => ''),
      $.session.root().catch(() => ''),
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
      fs,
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

  async function refreshHint($) {
    const generation = state.lifecycle.generation
    try {
      const eligible = await resolveEligibility($)
      if (state.lifecycle.generation !== generation) return
      state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
      await setHint(
        $,
        eligible?.isAuto && eligible.settings.enabled && eligible.allowRateCommand ? FEEDBACK_PROMPT_HINT : '',
      )
    } catch {}
  }

  function watchRated($, home, sessionId, startedAt, generation) {
    stopTimers()
    state.watchStartedAt = startedAt
    state.watch = $.clock.every(FEEDBACK_WATCH_INTERVAL_MS, () => {
      void (async () => {
        try {
          if (state.lifecycle.generation !== generation) {
            stopTimers()
            return
          }
          const now = await $.clock.now()
          if (now - state.watchStartedAt >= FEEDBACK_WATCH_MAX_MS) {
            stopTimers()
            return
          }
          const fs = modFs($)
          const cfg = await readModFeedbackSettings(fs, `${home}/${FEEDBACK_CONFIG_FILE}`)
          if (state.lifecycle.generation !== generation) {
            stopTimers()
            return
          }
          if (!cfg.enabled) {
            await clearBanner($)
            await setHint($, '')
            return
          }
          const feedbackState = await readModFeedbackState(fs, `${home}/${FEEDBACK_STATE_FILE}`)
          if (state.lifecycle.generation !== generation) {
            stopTimers()
            return
          }
          const entry = feedbackState.sessions[sessionId]
          if (entry && entry.ratedAt >= state.watchStartedAt) {
            stopTimers()
            const active = await read($, feedbackPrompt)
            if (active?.sessionId !== sessionId || state.lifecycle.generation !== generation) return
            const rated = { sessionId, status: 'rated', grade: entry.grade }
            await update($, feedbackPrompt, () => rated)
            state.clear = $.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
              void clearBanner($)
            })
          }
        } catch {}
      })()
    })
  }

  async function handleAction($, sessionId, action) {
    if (action === 'dismiss') {
      await clearBanner($)
      return
    }
    if (state.submitting) return
    const generation = state.lifecycle.generation
    state.submitting = true
    stopTimers()
    try {
      const submitting = { sessionId, status: 'submitting', grade: action }
      await update($, feedbackPrompt, () => submitting)
      const now = await $.clock.now()
      const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
      const mock = mockOrigin(await $.env.get('NEXUS_ULTRAFAST_MOCK_URL'))
      let key = ''
      let gatewayUrl = FIREWORKS_GATEWAY_URL
      if (mock) {
        key = MOCK_API_KEY
        gatewayUrl = mock
      } else {
        // Resolve rating keys strictly from user settings / Nexus's apiKeyHelper
        // and pin submissions to api.fireworks.ai, never reading keys or gateway
        // URLs from $.env (which can include repository-controlled project settings).
        const user = await $.settings.read({ source: 'user' }).catch(() => null)
        const resolved = await userKey($, user, now)
        key = typeof resolved === 'string' ? resolved.trim() : String(resolved?.key ?? '').trim()
      }
      const result = await submitFeedbackRating({
        fetch: (url, init) => $.http.fetch(url, init),
        key,
        sessionId,
        grade: action,
        gatewayUrl,
        allowLoopback: Boolean(mock),
        now,
        clock: () => $.clock.now(),
        cache: state.account,
        after: (ms, fn) => $.clock.after(ms, fn),
      })
      if (result.ok) {
        if (home) {
          try {
            await persistModFeedbackRated({
              fs: modFs($),
              home,
              sessionId,
              grade: action,
              now,
              clock: () => $.clock.now(),
              sleep: ms => sleepWithClock($, ms),
            })
          } catch {}
        }
        if (state.lifecycle.generation !== generation) return
        const active = await read($, feedbackPrompt)
        if (active?.sessionId !== sessionId) return
        const rated = { sessionId, status: 'rated', grade: action }
        await update($, feedbackPrompt, () => rated)
        state.clear = $.clock.after(FEEDBACK_RATED_FLASH_MS, () => {
          void clearBanner($)
        })
        return
      }
      if (state.lifecycle.generation !== generation) return
      const active = await read($, feedbackPrompt)
      if (active?.sessionId !== sessionId) return
      const failed = {
        sessionId,
        status: 'error',
        message: formatFeedbackSubmitError(result, {
          allowRateCommand: !state.lifecycle.customRateOverride,
        }),
      }
      await update($, feedbackPrompt, () => failed)
      state.clear = $.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
        void clearBanner($)
      })
    } catch {
      try {
        if (state.lifecycle.generation !== generation) return
        const active = await read($, feedbackPrompt)
        if (active?.sessionId !== sessionId) return
        const failed = {
          sessionId,
          status: 'error',
          message: formatFeedbackSubmitError(null, {
            allowRateCommand: !state.lifecycle.customRateOverride,
          }),
        }
        await update($, feedbackPrompt, () => failed)
        state.clear = $.clock.after(FEEDBACK_ERROR_FLASH_MS, () => {
          void clearBanner($)
        })
      } catch {}
    } finally {
      state.submitting = false
    }
  }

  async function publishClaimed($, pending) {
    if (state.lifecycle.generation !== pending.generation) return
    try {
      const currentStatus = (await read($, feedbackPrompt))?.status
      if (currentStatus === 'remind' || currentStatus === 'tip') return
    } catch {}

    const outcome = await claimAndPersistFeedbackPrompt({
      fs: modFs($),
      home: pending.home,
      env: pending.env,
      conversation: pending.conversation,
      generation: pending.generation,
      lifecycle: state.lifecycle,
      session: state.feedback,
      checkStartedAt: pending.checkStartedAt,
      settingsEnabledAtStart: pending.settingsEnabledAtStart,
      allowRateCommand: pending.allowRateCommand,
      readSessionId: () => readSessionId($),
      now: () => $.clock.now(),
      clock: () => $.clock.now(),
      sleep: ms => sleepWithClock($, ms),
      random,
    })
    if (state.lifecycle.generation !== pending.generation) return
    if (!outcome.settingsEnabled && pending.settingsEnabledAtStart) {
      await setHint($, '')
    }
    if (!outcome.persisted || outcome.kind === 'none') return

    const liveSessionId = await readSessionId($)
    if (!liveSessionId || liveSessionId !== pending.conversation) return
    if (state.lifecycle.generation !== pending.generation) return

    state.lifecycle.activePromptId += 1
    state.lifecycle.renderedPromptId = 0
    const prompt = { sessionId: pending.conversation, status: outcome.kind }
    await update($, feedbackPrompt, () => prompt)
    if (outcome.kind === 'remind' && state.lifecycle.generation === pending.generation) {
      watchRated($, pending.home, pending.conversation, outcome.now, pending.generation)
    }
  }

  function schedulePendingCommit($) {
    if (state.pendingTimer || !state.lifecycle.pendingNudge) return
    state.pendingTimer = $.clock.after(0, () => {
      state.pendingTimer = null
      const commit = flushPending($).finally(() => {
        if (state.pendingCommit === commit) state.pendingCommit = null
      })
      state.pendingCommit = commit
    })
  }

  async function flushPending($) {
    if (state.checking) return
    const pending = state.lifecycle.pendingNudge
    if (!pending) return
    if (isFeedbackBannerSuppressed(state.lifecycle, { timerActive: isBannerTimerActive() })) return
    state.lifecycle.pendingNudge = null
    state.checking = true
    try {
      await publishClaimed($, pending)
    } catch {
      // Keep UI responsive if deferred feedback commit fails.
    } finally {
      state.checking = false
    }
  }

  async function maybeNudge($, event) {
    if (state.checking) return
    if (!isCountableFeedbackTurn(event)) return
    let generation = state.lifecycle.generation
    state.checking = true
    try {
      const checkStartedAt = await $.clock.now()
      const eligible = await resolveEligibility($)
      if (state.lifecycle.generation !== generation) return
      if (!eligible || !eligible.isAuto) {
        state.lifecycle.pendingNudge = null
        state.lifecycle.customRateOverride = eligible ? !eligible.allowRateCommand : false
        await clearBanner($)
        await setHint($, '')
        return
      }
      const { home, env, settings, allowRateCommand } = eligible
      state.lifecycle.customRateOverride = !allowRateCommand
      await setHint($, settings.enabled && allowRateCommand ? FEEDBACK_PROMPT_HINT : '')

      const conversation = await readSessionId($)
      if (state.lifecycle.generation !== generation || !conversation) return
      if (feedbackConversationSeen(state.feedback, conversation, random)) {
        generation = bumpFeedbackGeneration(state.lifecycle)
        await clearBanner($)
      }

      state.feedback.autoTurns += 1
      state.feedback.turnsSinceSurvey += 1

      try {
        const currentStatus = (await read($, feedbackPrompt))?.status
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
      await publishClaimed($, pending)
    } catch {
      // Keep turns uninterrupted if feedback state is unreadable or unwritable.
    } finally {
      state.checking = false
    }
  }

  async function onSessionStart($, { waitForHint = false } = {}) {
    state.feedback = newFeedbackSession(random)
    bumpFeedbackGeneration(state.lifecycle)
    await clearBanner($)
    const hint = refreshHint($).catch(() => {})
    if (waitForHint) await hint
  }

  function onSessionEnd($, e) {
    if (!feedbackSessionEnded(state.feedback, e?.reason, random)) {
      return Promise.resolve()
    }
    bumpFeedbackGeneration(state.lifecycle)
    return Promise.all([
      clearBanner($).catch(() => {}),
      refreshHint($).catch(() => {}),
    ]).then(() => undefined)
  }

  function onPromptSubmit($, e) {
    state.lifecycle.pendingNudge = null
    state.pendingTimer?.cancel()
    state.pendingTimer = null
    if (state.submitting) {
      return Promise.resolve()
    }
    return read($, feedbackPrompt)
      .then(current => {
        if (shouldClearBannerOnPromptSubmit(state.lifecycle, {
          text: e?.text,
          promptStatus: current?.status ?? null,
          allowRateCommand: !state.lifecycle.customRateOverride,
        })) {
          return clearBanner($)
        }
        return undefined
      })
      .catch(() => {})
  }

  function onAbovePromptRender($, { hasSurvey, isWorking, bannerShowing, promptStatus }) {
    const result = recordAbovePromptRender(state.lifecycle, {
      hasSurvey,
      isWorking,
      bannerShowing,
      promptStatus,
    })
    if (result.shouldCommitPending) {
      schedulePendingCommit($)
    }
    return {
      ...result,
      customRateOverride: state.lifecycle.customRateOverride,
    }
  }

  async function onPromptHintRender($, e, next) {
    try {
      const hint = await read($, feedbackHint)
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
