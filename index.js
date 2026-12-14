/**
 * `dsh-step-meter` — one measurement per model step, one line in the next prompt.
 *
 * A DSH *turn* may contain many *steps*: each assistant message that carries
 * tool calls ends a step, its tool batch runs, and the loop opens the next
 * step with the results. Cost therefore accrues per step, not per turn, and a
 * model that only sees a per-turn summary cannot tell a cheap step from an
 * expensive one.
 *
 * This plugin closes exactly that gap and nothing else:
 *
 * - On `step/end` — the moment the step's `assistant/message` and its usage are
 *   already committed — it reads context occupancy, cumulative provider usage,
 *   and elapsed time, and formats one `[meter]` line into the session's pending
 *   slot.
 * - On the next `agent/pre-step`, it appends that line as one `user` message so
 *   the model sees what its last step actually cost.
 *
 * It registers no tool, changes no prompt or persona, rewrites no context, and
 * restricts nothing: it is an ordinary Host plugin, so every agent preset —
 * `minimal`, `standard`, or a custom one — gets it without being told.
 *
 * State lives in a `WeakMap` keyed by the live `Session`, so it disappears with
 * the session and never has to be reconstructed from the log.
 *
 * @module dsh-step-meter
 */

import { randomUUID } from 'node:crypto'
import { formatMeter, readMetrics } from './lib/meter.js'

/** Loader diagnostic name. */
export const name = 'step-meter'

/**
 * Services this row needs. All three are mounted by `@deepseek-ai/dsh-base`, so
 * the row activates in any profile that composes the base bundle and stays
 * inactive, rather than throwing, in one that does not.
 */
export const inject = ['sessionProjections', 'tokenMeter', 'systemPrompt']

/**
 * Minimal one-sentence system-prompt anchor explaining `[meter]` and its per-step
 * Δcontext reading. Automatically skipped by presets with `complete: true`.
 */
export const METER_PROMPT_SENTENCE =
  'After each step, a [meter] line reports your step count, context size (with per-step Δ), cumulative tokens, and elapsed time; use it to keep tool outputs compact and avoid unnecessary steps.'

// No `Config` export: a row without a declared schema receives its raw config
// untouched. A plain JSON Schema here would make Cordis call `.validate` on it
// and fail activation.

/**
 * Per-session bookkeeping.
 * @typedef {object} SessionState
 * @property {number | undefined} turnStartedAt - commit time of this turn's `turn/start`.
 * @property {number | undefined} stepStartedAt - commit time of this step's `step/start`.
 * @property {string | undefined} pending - the formatted line awaiting delivery.
 */

/**
 * Build an empty state record.
 * @returns {SessionState} the record.
 */
function emptyState() {
  return {
    turnStartedAt: undefined,
    stepStartedAt: undefined,
    lastContextTokens: undefined,
    pending: undefined,
    logChecked: false,
  }
}

/**
 * Extract the `context X` token count from a previously delivered `[meter]` line.
 * @param {object} event - a `user/message` event with `source.kind === 'step-meter'`.
 * @returns {number | undefined}
 */
function parseMeterContextTokens(event) {
  const blocks = event?.data?.content
  if (!Array.isArray(blocks)) return undefined
  for (const block of blocks) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const match = block.text.match(/\|\s*context\s+([\d,]+)/)
    if (!match) continue
    const parsed = Number(match[1].replaceAll(',', ''))
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * The plugin body.
 * @param {object} ctx - registrant context.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.systemPrompt?.section?.({
    name: 'step-meter',
    order: 10150,
    interpolate: false,
    text: METER_PROMPT_SENTENCE,
  })
  /**
   * Per-session state. Keyed weakly: a disposed session takes its record with it.
   * @type {WeakMap<object, SessionState>}
   */
  const states = new WeakMap()

  /**
   * Resolve the state record for one session, creating it on first sight.
   * @param {object} session - live Session.
   * @returns {SessionState} its record.
   */
  function stateOf(session) {
    let state = states.get(session)
    if (state === undefined) {
      state = emptyState()
      states.set(session, state)
    }
    return state
  }

  /**
   * Resolve the live Session behind an agent.
   *
   * `Agent.session` exists on the live loop instance but is not part of the
   * narrow `Agent` type, so a plugin that only needs the identity falls back to
   * the session store, read optionally to keep the declared injection list
   * small.
   * @param {object} agent - the step's agent.
   * @returns {object | undefined} its session.
   */
  function sessionOf(agent) {
    const direct = agent?.session
    if (direct !== undefined && direct !== null) return direct
    const id = agent?.id
    if (id === undefined) return undefined
    try {
      return ctx.get('sessions')?.get?.(id)
    } catch {
      return undefined
    }
  }

  // ---- measurement, at the moment each step closes ------------------------

  /**
   * Recover a start time from the durable log when this plugin did not observe
   * the opening event.
   *
   * State lives in memory and is keyed weakly, so a plugin that mounts
   * mid-turn — a profile recomposition, an HMR reload, or a session resumed in
   * a fresh process — holds no start clock. The log still has one: every event
   * carries its commit time. Recovering it lets the meter report real elapsed
   * time instead of dropping the field for the rest of the turn.
   *
   * The walk goes backwards and stops at the turn's own opening event, so its
   * cost is bounded by the current turn, never by total session length.
   *
   * @param {object} session - the live session.
   * @param {number} fromSeq - the seq to search below.
   * @returns {{turnStartedAt?: number, stepStartedAt?: number}} what was found.
   */
  function recoverStartTimes(session, fromSeq) {
    /** @type {{turnStartedAt?: number, stepStartedAt?: number}} */
    const found = {}
    // Both reads are optional capabilities, not assumed ones: a stub or an
    // older session shape simply reports nothing.
    if (typeof session?.eventAt !== 'function') return found
    const lastSeq = typeof session.seq === 'number' ? session.seq : fromSeq
    const end = Math.min(fromSeq, lastSeq)
    for (let cursor = end - 1; cursor >= 0; cursor -= 1) {
      const event = session.eventAt(cursor)
      if (event === undefined) return found
      if (typeof event.time !== 'number') continue
      if (event.type === 'step/start' && found.stepStartedAt === undefined) {
        found.stepStartedAt = event.time
      } else if (event.type === 'turn/start') {
        if (found.turnStartedAt === undefined) found.turnStartedAt = event.time
        // Nothing before the turn's opening event belongs to this step.
        return found
      }
    }
    return found
  }

  /**
   * Recover an undelivered final `step/end` measurement and the prior
   * `lastContextTokens` baseline from the durable log when a fresh `Session`
   * instance is created on resume (`session/load` / process restart).
   *
   * Bounded: walks backwards at most `MAX_RECOVERY_SCAN` events and stops as
   * soon as it reaches a previously delivered `step-meter` notice.
   *
   * @param {object} session - the live session.
   * @param {SessionState} state - its in-memory state record.
   * @param {boolean} allowPending - true on `agent/pre-step`, false inside `step/end`.
   */
  function recoverAfterReload(session, state, allowPending) {
    if (state.logChecked) return
    state.logChecked = true
    if (typeof session?.eventAt !== 'function' || typeof session.seq !== 'number' || session.seq <= 0) {
      return
    }

    const MAX_RECOVERY_SCAN = 512
    const stopAt = Math.max(0, session.seq - MAX_RECOVERY_SCAN)
    /** @type {object | undefined} */
    let undeliveredStepEnd
    /** @type {number | undefined} */
    let priorContextTokens

    for (let cursor = session.seq - 1; cursor >= stopAt; cursor -= 1) {
      const event = session.eventAt(cursor)
      if (event === undefined) break
      if (event.type === 'user/message' && event.data?.source?.kind === 'step-meter') {
        const parsed = parseMeterContextTokens(event)
        if (parsed !== undefined) priorContextTokens = parsed
        break
      }
      if (event.type === 'step/end' && undeliveredStepEnd === undefined) {
        undeliveredStepEnd = event
      }
    }

    if (state.lastContextTokens === undefined && priorContextTokens !== undefined) {
      state.lastContextTokens = priorContextTokens
    }

    if (!allowPending || state.pending !== undefined || undeliveredStepEnd === undefined) {
      return
    }

    const data = undeliveredStepEnd.data ?? {}
    const fromSeq = typeof undeliveredStepEnd.seq === 'number' ? undeliveredStepEnd.seq : session.seq
    const clocks = recoverStartTimes(session, fromSeq)
    const closedAt = typeof undeliveredStepEnd.time === 'number' ? undeliveredStepEnd.time : undefined
    /** @type {Record<string, number>} */
    const reading = {}
    if (typeof data.turn === 'number') reading.turn = data.turn
    if (typeof data.step === 'number') reading.step = data.step
    const metrics = readMetrics(ctx, session)
    Object.assign(reading, metrics)
    if (typeof metrics.contextTokens === 'number' && Number.isFinite(metrics.contextTokens)) {
      if (typeof state.lastContextTokens === 'number') {
        reading.contextDelta = metrics.contextTokens - state.lastContextTokens
      }
      state.lastContextTokens = metrics.contextTokens
    }
    if (closedAt !== undefined && clocks.stepStartedAt !== undefined) {
      reading.stepElapsedMs = Math.max(0, closedAt - clocks.stepStartedAt)
    }
    if (closedAt !== undefined && clocks.turnStartedAt !== undefined) {
      reading.turnElapsedMs = Math.max(0, closedAt - clocks.turnStartedAt)
    }
    state.pending = formatMeter(reading)
  }

  // `session/event` is the post-commit append feed. `step/end` is appended
  // after the step's assistant message and tool results, so by the time this
  // listener runs the step's usage is durable and the projections hold it.
  ctx.on('session/event', (session, event) => {
    const state = stateOf(session)
    const data = event?.data ?? {}

    switch (event?.type) {
      case 'turn/start':
        state.turnStartedAt = typeof event.time === 'number' ? event.time : Date.now()
        state.stepStartedAt = undefined
        return
      case 'step/start':
        state.stepStartedAt = typeof event.time === 'number' ? event.time : Date.now()
        return
      case 'turn/end':
        state.turnStartedAt = undefined
        state.stepStartedAt = undefined
        return
      case 'step/end':
        break
      default:
        return
    }

    // Recover prior `lastContextTokens` if this session was resumed before a
    // `pre-step` fired, while never creating a duplicate pending line here.
    if (!state.logChecked) {
      recoverAfterReload(session, state, false)
    }

    // A step that closed without a start clock means this plugin mounted after
    // the step opened; the log still knows when it did.
    if (state.stepStartedAt === undefined || state.turnStartedAt === undefined) {
      const recovered = recoverStartTimes(session, typeof event.seq === 'number' ? event.seq : Infinity)
      if (state.stepStartedAt === undefined) state.stepStartedAt = recovered.stepStartedAt
      if (state.turnStartedAt === undefined) state.turnStartedAt = recovered.turnStartedAt
    }

    // Commit-to-commit, so the figure does not depend on when this listener ran.
    const closedAt = typeof event.time === 'number' ? event.time : Date.now()
    /** @type {Record<string, number>} */
    const reading = {}
    if (typeof data.turn === 'number') reading.turn = data.turn
    if (typeof data.step === 'number') reading.step = data.step
    const metrics = readMetrics(ctx, session)
    Object.assign(reading, metrics)
    if (typeof metrics.contextTokens === 'number' && Number.isFinite(metrics.contextTokens)) {
      if (typeof state.lastContextTokens === 'number') {
        reading.contextDelta = metrics.contextTokens - state.lastContextTokens
      }
      state.lastContextTokens = metrics.contextTokens
    }
    if (state.stepStartedAt !== undefined) {
      reading.stepElapsedMs = Math.max(0, closedAt - state.stepStartedAt)
    }
    if (state.turnStartedAt !== undefined) {
      reading.turnElapsedMs = Math.max(0, closedAt - state.turnStartedAt)
    }

    state.pending = formatMeter(reading)
    state.stepStartedAt = undefined
  })

  // ---- delivery, immediately before the next request ----------------------

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind === 'reject') return decision

    const session = sessionOf(payload?.agent)
    if (session === undefined) return decision

    const state = stateOf(session)
    if (!state.logChecked) {
      recoverAfterReload(session, state, true)
    }
    const line = state.pending
    if (line === undefined) return decision

    // An empty waking turn spends no model call — the loop closes the turn
    // without opening a request. Appending anything here would turn that
    // no-op into a real charge, so this step passes untouched and the line
    // stays pending for the first step that would actually call the model.
    if (payload.step === 1 && decision.messages.length === 0) return decision

    state.pending = undefined
    return {
      ...decision,
      messages: [
        ...decision.messages,
        {
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: line }],
          source: { kind: 'step-meter', form: 'notice', summary: 'step meter' },
        },
      ],
    }
  })
}
