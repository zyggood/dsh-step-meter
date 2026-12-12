/**
 * Pure metric reading and `[meter]` line formatting.
 *
 * Nothing here imports DSH: the plugin reads values DSH already computed and
 * this module turns them into one line. Keeping the shaping pure is what makes
 * the format testable without a live session.
 *
 * @module dsh-step-meter/lib/meter
 */

/**
 * Group digits with thousands separators, so a six-figure token count is
 * readable at a glance in the prompt.
 * @param {number} value - a non-negative integer.
 * @returns {string} the grouped digits, e.g. `272,000`.
 */
export function formatCount(value) {
  const whole = Math.trunc(value)
  const negative = whole < 0
  const digits = String(Math.abs(whole))
  let grouped = ''
  for (let index = 0; index < digits.length; index += 1) {
    if (index > 0 && (digits.length - index) % 3 === 0) grouped += ','
    grouped += digits[index]
  }
  return negative ? `-${grouped}` : grouped
}

/**
 * Format a signed per-step delta with an explicit `+` or `-` prefix and
 * thousands separators, e.g. `+5,485`, `-3,200`, `+0`.
 * @param {number} delta - a finite integer delta.
 * @returns {string} the signed delta string.
 */
export function formatSignedDelta(delta) {
  const whole = Math.trunc(delta)
  const sign = whole >= 0 ? '+' : '-'
  return `${sign}${formatCount(Math.abs(whole))}`
}

/**
 * Render an elapsed duration as the shortest honest form: whole seconds below
 * one minute, then `1m 05s` above it.
 * @param {number} milliseconds - non-negative elapsed time.
 * @returns {string} e.g. `6s`, `42s`, `1m 05s`.
 */
export function formatDuration(milliseconds) {
  const totalSeconds = Math.max(0, Math.round(milliseconds / 1000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

/**
 * Whether a value is a usable non-negative finite number.
 * @param {unknown} value - candidate.
 * @returns {boolean} true when it may be formatted as a count.
 */
function isCount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/**
 * Whether a value is a usable finite number (positive, zero, or negative).
 * @param {unknown} value - candidate.
 * @returns {boolean} true when it may be formatted as a signed delta.
 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Format one reading as the `[meter]` line the model receives.
 *
 * Every field is optional because DSH reports each one at a different moment:
 * provider usage only arrives with a settled assistant message, and a route
 * capacity only when an adapter advertises one. An absent field is omitted
 * rather than printed as a guess, so the line never claims a measurement that
 * was not taken — and a missing position is omitted too, so a malformed event
 * can never produce `NaN`.
 *
 * @param {object} reading - one step's measurements.
 * @param {number} [reading.turn] - 1-based turn number.
 * @param {number} [reading.step] - 1-based step number within the turn.
 * @param {number} [reading.contextTokens] - prompt tokens the next request will carry.
 * @param {number} [reading.contextWindow] - the route's prompt capacity.
 * @param {number} [reading.inputTokens] - cumulative input tokens, all buckets.
 * @param {number} [reading.cachedTokens] - the cache-read share of `inputTokens`.
 * @param {number} [reading.outputTokens] - cumulative output tokens.
 * @param {number} [reading.stepElapsedMs] - commit-to-commit wall clock of the closed step.
 * @param {number} [reading.turnElapsedMs] - commit-to-commit wall clock of the turn so far.
 * @returns {string} one line, ending with a period.
 */
export function formatMeter(reading) {
  const parts = []

  const position = []
  if (isCount(reading.turn)) position.push(`turn ${formatCount(reading.turn)}`)
  if (isCount(reading.step)) position.push(`step ${formatCount(reading.step)}`)
  if (position.length > 0) parts.push(position.join(' '))

  const { contextTokens, contextDelta, contextWindow } = reading
  if (isCount(contextTokens)) {
    const deltaPart = isFiniteNumber(contextDelta) ? ` (${formatSignedDelta(contextDelta)})` : ''
    parts.push(
      isCount(contextWindow) && contextWindow > 0
        ? `context ${formatCount(contextTokens)}${deltaPart} / ${formatCount(contextWindow)} tokens`
        : `context ${formatCount(contextTokens)}${deltaPart} tokens`,
    )
  }

  const totals = []
  if (isCount(reading.inputTokens)) {
    // The share, never a second total: DSH's usage buckets are disjoint, so
    // the parenthetical must stay strictly below the figure it qualifies.
    const cached = isCount(reading.cachedTokens) && reading.cachedTokens > 0
      && reading.cachedTokens <= reading.inputTokens
      ? ` (cached ${formatCount(reading.cachedTokens)})`
      : ''
    totals.push(`total in ${formatCount(reading.inputTokens)}${cached}`)
  }
  if (isCount(reading.outputTokens)) totals.push(`out ${formatCount(reading.outputTokens)}`)
  if (totals.length > 0) parts.push(totals.join(' '))

  const step = isCount(reading.stepElapsedMs) ? `step ${formatDuration(reading.stepElapsedMs)}` : undefined
  const turn = isCount(reading.turnElapsedMs) ? `turn ${formatDuration(reading.turnElapsedMs)}` : undefined
  if (step !== undefined && turn !== undefined) parts.push(`${step} (${turn})`)
  else if (step !== undefined) parts.push(step)
  else if (turn !== undefined) parts.push(turn)

  if (parts.length === 0) return '[meter]'
  return `[meter] ${parts.join(' | ')}.`
}

/**
 * Read one step's measurements from DSH's own services.
 *
 * `sessionProjections.snapshot()` returns `{ asOfSeq, values }`, so every read
 * goes through `.values`. Context occupancy prefers the `contextPressure`
 * projection — which bills the prompt the *next* request will send — and falls
 * back to a fresh measurement only when the projection has no figure yet, as
 * happens on a session whose provider has not reported usage.
 *
 * A failure in one source must not lose the others, so each read is guarded
 * separately; the caller treats a missing field as "not measurable".
 *
 * @param {object} services - the injected DSH services.
 * @param {object} services.sessionProjections - projection registry.
 * @param {object} services.tokenMeter - token meter.
 * @param {object} session - the live session to read.
 * @returns {{contextTokens?: number, contextWindow?: number, inputTokens?: number, cachedTokens?: number, outputTokens?: number}} readings.
 */
export function readMetrics({ sessionProjections, tokenMeter }, session) {
  /** @type {Record<string, number>} */
  const metrics = {}

  let values
  try {
    values = sessionProjections.snapshot(session, ['tokenUsage', 'contextPressure'])?.values
  } catch {
    values = undefined
  }

  const pressure = values?.contextPressure
  const usage = values?.tokenUsage

  // DSH's four usage buckets are disjoint: `uncachedInputTokens` excludes the
  // cache buckets rather than containing them. A "total in" that printed only
  // the uncached bucket would come out smaller than its own cached share, so
  // the total is the three prompt-side buckets summed — the same arithmetic
  // DSH's own `pressureFrom` uses. The cached figure stays a share of that
  // total, which is what makes the parenthetical readable as "of which".
  const buckets = [usage?.uncachedInputTokens, usage?.cacheReadTokens, usage?.cacheWriteTokens]
  const knownBuckets = buckets.filter(isCount)
  if (knownBuckets.length > 0) {
    metrics.inputTokens = knownBuckets.reduce((sum, value) => sum + value, 0)
  }
  if (isCount(usage?.cacheReadTokens)) metrics.cachedTokens = usage.cacheReadTokens
  if (isCount(usage?.outputTokens)) metrics.outputTokens = usage.outputTokens

  if (isCount(pressure?.contextWindow) && pressure.contextWindow > 0) {
    metrics.contextWindow = pressure.contextWindow
  }

  let contextTokens
  if (isCount(pressure?.projectedTokens)) contextTokens = pressure.projectedTokens
  else if (isCount(pressure?.pressureTokens)) contextTokens = pressure.pressureTokens
  if (contextTokens === undefined) {
    try {
      const measured = tokenMeter?.measure?.(session)
      if (isCount(measured?.totalTokens)) contextTokens = measured.totalTokens
    } catch {
      // Not measurable on this session; the line omits context entirely.
    }
  }
  if (contextTokens !== undefined) metrics.contextTokens = contextTokens

  return metrics
}
