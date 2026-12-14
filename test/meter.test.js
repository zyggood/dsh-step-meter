/**
 * Unit tests for `dsh-step-meter`.
 *
 * These run on plain Node: the plugin imports only `node:*` built-ins, and the
 * harness below stands in for Cordis, so the whole delivery path is exercised
 * without a running Harness.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, inject, METER_PROMPT_SENTENCE, name } from '../index.js'
import { formatCount, formatDuration, formatMeter, formatSignedDelta, readMetrics } from '../lib/meter.js'

/**
 * A minimal Cordis stand-in: records listeners and serves optional services.
 * @param {Record<string, unknown>} [services] - extra services for `ctx.get`.
 * @returns {object} a context plus the recorded handlers.
 */
function fakeContext(services = {}) {
  /** @type {Map<string, Function[]>} */
  const handlers = new Map()
  const ctx = {
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    get(service) {
      return services[service]
    },
  }
  /**
   * Invoke every recorded listener for one event, in registration order.
   * @param {string} event - event name.
   * @param {...unknown} args - payload arguments.
   * @returns {Promise<unknown[]>} the listeners' results.
   */
  async function emit(event, ...args) {
    const list = handlers.get(event) ?? []
    const results = []
    for (const handler of list) results.push(await handler(...args))
    return results
  }
  /**
   * Run a waterfall listener the way Cordis composes it: the handler receives
   * the payload, the `next` continuation, and any earlier listener's output.
   * @param {string} event - event name.
   * @param {object} payload - event payload.
   * @param {Function} [terminal] - the default `next` decision producer.
   * @returns {Promise<object>} the final decision.
   */
  async function waterfall(event, payload, terminal) {
    const list = handlers.get(event) ?? []
    const base = terminal ?? (async () => ({ kind: 'enter', messages: [] }))
    if (list.length === 0) return base()
    let composed = base
    // Registration order: the first listener is the innermost `next`.
    for (const handler of [...list].reverse()) {
      const inner = composed
      composed = () => handler(payload, inner)
    }
    return composed()
  }
  return { ctx, emit, waterfall }
}

/**
 * A fake Session with a stable identity and an event time.
 * @param {string} [id] - session id.
 * @returns {object} the session.
 */
function fakeSession(id = 'session-test') {
  return { id, header: { id } }
}

/**
 * A fake agent that carries its session, as the live loop instance does.
 * @param {object} session - the session it drives.
 * @returns {object} the agent.
 */
function fakeAgent(session) {
  return { id: session.id, session }
}

/**
 * Build one committed `session/event` payload.
 * @param {string} type - event type.
 * @param {object} data - event data.
 * @param {number} [time] - commit time.
 * @param {number} [seq] - commit position, when a fixture models a log.
 * @returns {object} the event envelope.
 */
function sessionEvent(type, data, time = Date.now(), seq = 0) {
  return { type, seq, time, data }
}

/**
 * A projection registry stand-in returning a fixed snapshot.
 * @param {object} values - the snapshot's `values`.
 * @returns {object} the service.
 */
function fakeProjections(values) {
  return {
    snapshot(_session, _keys) {
      return { asOfSeq: 7, values }
    },
  }
}

const emptyMeter = { measure: () => undefined }

// ---- formatting ---------------------------------------------------------

test('formatCount groups digits in threes', () => {
  assert.equal(formatCount(0), '0')
  assert.equal(formatCount(7), '7')
  assert.equal(formatCount(999), '999')
  assert.equal(formatCount(1000), '1,000')
  assert.equal(formatCount(48210), '48,210')
  assert.equal(formatCount(272000), '272,000')
  assert.equal(formatCount(1234567), '1,234,567')
})

test('formatDuration switches to minutes past sixty seconds', () => {
  assert.equal(formatDuration(0), '0s')
  assert.equal(formatDuration(1400), '1s')
  assert.equal(formatDuration(6000), '6s')
  assert.equal(formatDuration(42000), '42s')
  assert.equal(formatDuration(59000), '59s')
  assert.equal(formatDuration(60000), '1m 00s')
  assert.equal(formatDuration(65000), '1m 05s')
  assert.equal(formatDuration(125000), '2m 05s')
})

test('formatSignedDelta formats positive, negative, and zero deltas', () => {
  assert.equal(formatSignedDelta(0), '+0')
  assert.equal(formatSignedDelta(5485), '+5,485')
  assert.equal(formatSignedDelta(-3200), '-3,200')
})

test('formatMeter includes signed contextDelta when present', () => {
  const grew = formatMeter({
    turn: 1,
    step: 4,
    contextTokens: 48210,
    contextDelta: 14200,
    contextWindow: 272000,
    inputTokens: 120301,
    cachedTokens: 90120,
    outputTokens: 8442,
    stepElapsedMs: 6000,
    turnElapsedMs: 42000,
  })
  assert.equal(
    grew,
    '[meter] turn 1 step 4 | context 48,210 (+14,200) / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).',
  )
  const shrank = formatMeter({
    turn: 1,
    step: 5,
    contextTokens: 18000,
    contextDelta: -30210,
  })
  assert.equal(shrank, '[meter] turn 1 step 5 | context 18,000 (-30,210) tokens.')
})

test('formatMeter renders the documented full line', () => {
  const line = formatMeter({
    turn: 1,
    step: 4,
    contextTokens: 48210,
    contextWindow: 272000,
    inputTokens: 120301,
    cachedTokens: 90120,
    outputTokens: 8442,
    stepElapsedMs: 6000,
    turnElapsedMs: 42000,
  })
  assert.equal(
    line,
    '[meter] turn 1 step 4 | context 48,210 / 272,000 tokens | total in 120,301 (cached 90,120) out 8,442 | step 6s (turn 42s).',
  )
})

test('formatMeter omits every field it could not measure', () => {
  assert.equal(
    formatMeter({ turn: 2, step: 1 }),
    '[meter] turn 2 step 1.',
  )
})

test('formatMeter omits only the missing pieces, keeping the rest', () => {
  // No context window: the capacity suffix is dropped, not invented.
  assert.equal(
    formatMeter({ turn: 1, step: 2, contextTokens: 1500, stepElapsedMs: 3000 }),
    '[meter] turn 1 step 2 | context 1,500 tokens | step 3s.',
  )
  // No cache traffic reported: the parenthetical is dropped.
  assert.equal(
    formatMeter({ turn: 1, step: 1, inputTokens: 20, outputTokens: 5, stepElapsedMs: 1000 }),
    '[meter] turn 1 step 1 | total in 20 out 5 | step 1s.',
  )
  // Output without input keeps a single totals clause.
  assert.equal(
    formatMeter({ turn: 1, step: 1, outputTokens: 5 }),
    '[meter] turn 1 step 1 | out 5.',
  )
  // Turn timing absent, step timing present.
  assert.equal(
    formatMeter({ turn: 3, step: 2, stepElapsedMs: 2000 }),
    '[meter] turn 3 step 2 | step 2s.',
  )
})

test('formatMeter never prints a fabricated zero', () => {
  // A zero is a real measurement and stays; an absent one is omitted.
  assert.equal(
    formatMeter({ turn: 1, step: 1, contextTokens: 0, inputTokens: 0, outputTokens: 0 }),
    '[meter] turn 1 step 1 | context 0 tokens | total in 0 out 0.',
  )
})

test('formatMeter omits a missing position rather than printing NaN', () => {
  // Guards the asymmetry where the event layer checks `typeof data.turn` but
  // the formatter did not: a malformed event must degrade, not print NaN.
  assert.equal(formatMeter({}), '[meter]')
  assert.equal(formatMeter({ step: 3 }), '[meter] step 3.')
  assert.equal(formatMeter({ turn: 2 }), '[meter] turn 2.')
  assert.equal(formatMeter({ turn: undefined, step: undefined }), '[meter]')
  assert.ok(!formatMeter({ inputTokens: 10 }).includes('NaN'))
  assert.ok(!formatMeter({ turn: 1, step: 1 }).includes('NaN'))
})

// ---- metric reading -----------------------------------------------------

test('readMetrics takes the snapshot values, not the snapshot itself', () => {
  const metrics = readMetrics(
    {
      sessionProjections: fakeProjections({
        contextPressure: { projectedTokens: 48210, pressureTokens: 47000, contextWindow: 272000 },
        tokenUsage: { uncachedInputTokens: 120301, cacheReadTokens: 90120, outputTokens: 8442, cacheWriteTokens: 12 },
      }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  assert.deepEqual(metrics, {
    contextTokens: 48210,
    contextWindow: 272000,
    // The three prompt-side buckets summed: DSH's buckets are disjoint.
    inputTokens: 120301 + 90120 + 12,
    cachedTokens: 90120,
    outputTokens: 8442,
  })
})

test('total in is the sum of disjoint buckets, so cached never exceeds it', () => {
  // The regression this guards: printing only the uncached bucket produced
  // `total in 1,100 (cached 40,000)` — a parenthetical 36x its own total.
  const metrics = readMetrics(
    {
      sessionProjections: fakeProjections({
        tokenUsage: { uncachedInputTokens: 1100, cacheReadTokens: 40000, cacheWriteTokens: 0, outputTokens: 120 },
      }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  assert.equal(metrics.inputTokens, 41100, 'total input includes the cache read')
  assert.ok(
    metrics.cachedTokens <= metrics.inputTokens,
    'the cached share can never exceed the total it belongs to',
  )
  const line = formatMeter({ turn: 1, step: 1, ...metrics })
  assert.equal(line, '[meter] turn 1 step 1 | total in 41,100 (cached 40,000) out 120.')
})

test('cacheWriteTokens counts toward total input too', () => {
  const metrics = readMetrics(
    {
      sessionProjections: fakeProjections({
        tokenUsage: { uncachedInputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 250, outputTokens: 10 },
      }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  assert.equal(metrics.inputTokens, 750, 'a cache write is real prompt-side input')
  // A zero cache read is a real measurement, but adds no parenthetical.
  assert.equal(metrics.cachedTokens, 0)
  assert.equal(
    formatMeter({ turn: 1, step: 1, ...metrics }),
    '[meter] turn 1 step 1 | total in 750 out 10.',
  )
})

test('readMetrics survives a partially reported usage record', () => {
  const metrics = readMetrics(
    {
      sessionProjections: fakeProjections({ tokenUsage: { uncachedInputTokens: 900 } }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  // Missing buckets contribute nothing rather than poisoning the sum with NaN.
  assert.equal(metrics.inputTokens, 900)
  assert.equal(metrics.cachedTokens, undefined)
})

test('readMetrics prefers projectedTokens then pressureTokens', () => {
  const projected = readMetrics(
    {
      sessionProjections: fakeProjections({ contextPressure: { projectedTokens: 500, pressureTokens: 400 } }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  assert.equal(projected.contextTokens, 500)

  const pressure = readMetrics(
    {
      sessionProjections: fakeProjections({ contextPressure: { pressureTokens: 400 } }),
      tokenMeter: emptyMeter,
    },
    fakeSession(),
  )
  assert.equal(pressure.contextTokens, 400)
})

test('readMetrics falls back to tokenMeter.measure when no projection exists', () => {
  const metrics = readMetrics(
    {
      sessionProjections: fakeProjections({}),
      tokenMeter: { measure: () => ({ totalTokens: 1234 }) },
    },
    fakeSession(),
  )
  assert.equal(metrics.contextTokens, 1234)
  assert.equal(metrics.contextWindow, undefined)
})

test('readMetrics survives a throwing projection or meter', () => {
  const broken = readMetrics(
    {
      sessionProjections: {
        snapshot() {
          throw new Error('registry not ready')
        },
      },
      tokenMeter: {
        measure() {
          throw new Error('no route')
        },
      },
    },
    fakeSession(),
  )
  assert.deepEqual(broken, {})
})
// ---- the plugin wiring --------------------------------------------------

test('the plugin declares the required services, prompt sentence, and no Config', async () => {
  assert.deepEqual(inject, ['sessionProjections', 'tokenMeter', 'systemPrompt'])
  assert.equal(name, 'step-meter')
  assert.ok(typeof METER_PROMPT_SENTENCE === 'string' && METER_PROMPT_SENTENCE.includes('[meter]'))
  const plugin = await import('../index.js')
  assert.equal(plugin.Config, undefined, 'a JSON Schema Config would break activation')
})

test('apply registers the one-sentence systemPrompt section and tracks per-step contextDelta', async () => {
  const sections = []
  let projected = 8000
  const { ctx, emit, waterfall } = fakeContext()
  ctx.systemPrompt = { section: s => { sections.push(s); return () => {} } }
  ctx.sessionProjections = {
    snapshot: () => ({ asOfSeq: 1, values: { contextPressure: { projectedTokens: projected, contextWindow: 1000000 } } }),
  }
  ctx.tokenMeter = emptyMeter
  apply(ctx)

  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'step-meter')
  assert.equal(sections[0].interpolate, false)
  assert.equal(sections[0].text, METER_PROMPT_SENTENCE)

  const session = fakeSession('delta-session')
  const agent = fakeAgent(session)
  const wake = { id: 'w', role: 'user', content: [] }

  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, 1000))
  await emit('session/event', session, sessionEvent('step/start', { turn: 1, step: 1 }, 1000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }, 2000))
  const d1 = await waterfall('agent/pre-step', { agent, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [wake] }))
  assert.ok(d1.messages[1].content[0].text.includes('context 8,000 / 1,000,000 tokens'))

  projected = 14500
  await emit('session/event', session, sessionEvent('step/start', { turn: 1, step: 2 }, 2000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 2 }, 4000))
  const d2 = await waterfall('agent/pre-step', { agent, turn: 1, step: 3 }, async () => ({ kind: 'enter', messages: [wake] }))
  assert.ok(d2.messages[1].content[0].text.includes('context 14,500 (+6,500) / 1,000,000 tokens'))
})

test('the first step of a session injects nothing', async () => {
  const { ctx, waterfall } = fakeContext()
  apply(ctx)
  // No step has closed yet, so nothing is pending.
  const decision = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(fakeSession()), turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'wake', role: 'user', content: [] }] }),
  )
  assert.equal(decision.messages.length, 1)
  assert.equal(decision.messages[0].id, 'wake')
})

test('a closed step is delivered once, at the next step', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)

  // Turn 1, step 1 runs and closes.
  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, Date.now() - 5000))
  await emit('session/event', session, sessionEvent('step/start', { turn: 1, step: 1 }, Date.now() - 4000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))

  // The next step receives exactly one `[meter]` message, appended last.
  const wake = { id: 'tool-result', role: 'user', content: [{ type: 'text', text: 'ok' }] }
  const first = await waterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 2 },
    async () => ({ kind: 'enter', messages: [wake] }),
  )
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[0].id, 'tool-result')
  const injected = first.messages[1]
  assert.equal(injected.role, 'user')
  assert.equal(injected.source.kind, 'step-meter')
  assert.equal(injected.source.form, 'notice')
  assert.equal(injected.source.summary, 'step meter')
  assert.match(injected.content[0].text, /^\[meter\] turn 1 step 1 \| step \d+s \(turn \d+s\)\.$/)
  assert.ok(typeof injected.id === 'string' && injected.id.length > 0)

  // A second step boundary without a new closed step delivers nothing more.
  const second = await waterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 3 },
    async () => ({ kind: 'enter', messages: [wake] }),
  )
  assert.equal(second.messages.length, 1)
})

test('consecutive steps each measure, deliver, and clear their own slot', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)
  const wake = { id: 'w', role: 'user', content: [] }

  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, Date.now() - 10000))

  const lines = []
  for (let step = 1; step <= 3; step += 1) {
    await emit('session/event', session, sessionEvent('step/start', { turn: 1, step }, Date.now() - 1000))
    await emit('session/event', session, sessionEvent('step/end', { turn: 1, step }))
    const decision = await waterfall(
      'agent/pre-step',
      { agent, turn: 1, step: step + 1 },
      async () => ({ kind: 'enter', messages: [wake] }),
    )
    assert.equal(decision.messages.length, 2, `step ${step} delivers exactly one line`)
    lines.push(decision.messages[1].content[0].text)
  }

  assert.match(lines[0], /^\[meter\] turn 1 step 1 \| step 1s \(turn 1\ds?\)\.$/)
  assert.match(lines[1], /^\[meter\] turn 1 step 2 \|/)
  assert.match(lines[2], /^\[meter\] turn 1 step 3 \|/)
  // Each line reports its own step, in order.
  assert.ok(lines.every((line, index) => line.includes(`step ${index + 1} |`)))
})

test('the empty-wake guard refuses to turn a no-op turn into a charge', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)

  // A previous turn left a line pending.
  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, Date.now() - 3000))
  await emit('session/event', session, sessionEvent('step/start', { turn: 1, step: 1 }, Date.now() - 2000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))

  // The next turn is proposed with no waking messages: the loop would close it
  // without spending a model call (`phase.step === 0 && messages.length === 0`).
  const empty = await waterfall(
    'agent/pre-step',
    { agent, turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.equal(empty.messages.length, 0, 'nothing is injected into an empty wake')

  // The line is still pending, so the first real step of that turn gets it.
  const real = await waterfall(
    'agent/pre-step',
    { agent, turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  assert.equal(real.messages.length, 2)
  assert.match(real.messages[1].content[0].text, /^\[meter\]/)
})

test('a reject decision is returned unchanged and keeps the line pending', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)

  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, Date.now() - 1000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))

  const reject = { kind: 'reject' }
  const decision = await waterfall('agent/pre-step', { agent, turn: 1, step: 2 }, async () => reject)
  assert.equal(decision, reject, 'the exact decision object is returned')

  // Still pending afterwards: a rejected step never opened a request.
  const next = await waterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  assert.equal(next.messages.length, 2)
})

test('a decision carrying startsRequestSeries survives the rewrite', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)

  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))

  const decision = await waterfall(
    'agent/pre-step',
    { agent, turn: 1, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }], startsRequestSeries: true }),
  )
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
})

test('a closed turn clears its timing so a later turn measures itself', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = fakeSession()
  const agent = fakeAgent(session)
  const wake = async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] })

  await emit('session/event', session, sessionEvent('turn/start', { turn: 1 }, Date.now() - 60000))
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))
  await emit('session/event', session, sessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }))

  // Turn 2 reports only its own step timing, not turn 1's minute.
  await emit('session/event', session, sessionEvent('turn/start', { turn: 2 }, Date.now() - 1000))
  await emit('session/event', session, sessionEvent('step/start', { turn: 2, step: 1 }, Date.now() - 500))
  await emit('session/event', session, sessionEvent('step/end', { turn: 2, step: 1 }))
  const decision = await waterfall('agent/pre-step', { agent, turn: 2, step: 2 }, wake)
  const text = decision.messages[1].content[0].text
  assert.match(text, /^\[meter\] turn 2 step 1 \| step 1s \(turn 1s\)\.$/)
})

test('sessions are measured independently', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const first = fakeSession('session-a')
  const second = fakeSession('session-b')
  const wake = async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] })

  await emit('session/event', first, sessionEvent('step/end', { turn: 4, step: 9 }))
  const firstDecision = await waterfall('agent/pre-step', { agent: fakeAgent(first), turn: 4, step: 10 }, wake)
  assert.equal(firstDecision.messages.length, 2)
  assert.match(firstDecision.messages[1].content[0].text, /turn 4 step 9/)

  const secondDecision = await waterfall('agent/pre-step', { agent: fakeAgent(second), turn: 1, step: 1 }, wake)
  assert.equal(secondDecision.messages.length, 1, 'the other session has nothing pending')
})

test('a plugin that mounts mid-turn recovers its start clock from the log', async () => {
  // A profile recomposition can mount the plugin while a turn is already
  // running, so it never observes this turn's `turn/start` or `step/start`.
  // The log still holds both, and the meter must use them rather than
  // silently dropping the timing fields.
  const now = Date.now()
  /** @type {object[]} */
  const log = [
    sessionEvent('turn/start', { turn: 1 }, now - 40000, 0),
    sessionEvent('step/start', { turn: 1, step: 1 }, now - 30000, 1),
    sessionEvent('step/end', { turn: 1, step: 1 }, now - 25000, 2),
    sessionEvent('step/start', { turn: 1, step: 2 }, now - 30000, 3),
  ]
  const session = {
    id: 'session-mid-turn',
    seq: log.length,
    eventAt: index => log[index],
  }
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)

  // Only `step/end` for step 2 is delivered after mounting.
  const stepEnd = sessionEvent('step/end', { turn: 1, step: 2 }, now - 5000, 4)
  log.push(stepEnd)
  session.seq = log.length
  await emit('session/event', session, stepEnd)

  const decision = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(session), turn: 1, step: 3 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  const text = decision.messages[1].content[0].text
  // Recovered from the real `turn/start` (40s ago) and `step/start` (30s ago).
  assert.match(text, /^\[meter\] turn 1 step 2 \| step 25s \(turn 35s\)\.$/)
})

test('recovery reads no further back than the current turn', async () => {
  // A long previous turn must not leak into this one: the walk stops at the
  // newest `turn/start`.
  const now = Date.now()
  /** @type {object[]} */
  const log = [
    sessionEvent('turn/start', { turn: 1 }, now - 900000, 0),
    sessionEvent('step/start', { turn: 1, step: 1 }, now - 890000, 1),
    sessionEvent('step/end', { turn: 1, step: 1 }, now - 880000, 2),
    sessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, now - 870000, 3),
    sessionEvent('turn/start', { turn: 2 }, now - 8000, 4),
  ]
  const session = { id: 'session-two-turns', seq: log.length, eventAt: index => log[index] }
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)

  const stepEnd = sessionEvent('step/end', { turn: 2, step: 1 }, now, 5)
  log.push(stepEnd)
  session.seq = log.length
  await emit('session/event', session, stepEnd)

  const decision = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(session), turn: 2, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  const text = decision.messages[1].content[0].text
  // Turn 2 began 8s ago; no stale step clock from turn 1 is reused.
  assert.match(text, /^\[meter\] turn 2 step 1 \| turn 8s\.$/)
})

test('recovery is optional: a session without eventAt still measures what it saw', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  const session = { id: 'session-no-eventat' }
  await emit('session/event', session, sessionEvent('step/end', { turn: 1, step: 1 }))
  const decision = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(session), turn: 1, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  // Position is always known; timing is simply omitted.
  assert.match(decision.messages[1].content[0].text, /^\[meter\] turn 1 step 1\.$/)
})

test('an agent without a resolvable session is left alone', async () => {
  const { ctx, emit, waterfall } = fakeContext()
  apply(ctx)
  await emit('session/event', fakeSession(), sessionEvent('step/end', { turn: 1, step: 1 }))

  const decision = await waterfall(
    'agent/pre-step',
    { agent: { id: 'unknown-agent' }, turn: 1, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  assert.equal(decision.messages.length, 1)
})

test('the session store is used when the agent does not expose its session', async () => {
  const session = fakeSession('session-from-store')
  const { ctx, emit, waterfall } = fakeContext({ sessions: { get: id => (id === session.id ? session : undefined) } })
  apply(ctx)

  await emit('session/event', session, sessionEvent('step/end', { turn: 2, step: 2 }))
  const decision = await waterfall(
    'agent/pre-step',
    { agent: { id: session.id }, turn: 2, step: 3 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  assert.equal(decision.messages.length, 2)
  assert.match(decision.messages[1].content[0].text, /turn 2 step 2/)
})

test('resumed session (session/load) recovers undelivered final step/end and contextDelta baseline', async () => {
  const now = 1_700_000_000_000
  let projected = 84_000
  const log = [
    sessionEvent('turn/start', { turn: 1 }, now - 50_000, 0),
    sessionEvent('step/start', { turn: 1, step: 1 }, now - 50_000, 1),
    sessionEvent('step/end', { turn: 1, step: 1 }, now - 40_000, 2),
    sessionEvent('step/start', { turn: 1, step: 2 }, now - 40_000, 3),
    sessionEvent(
      'user/message',
      {
        id: 'm-1',
        role: 'user',
        content: [{ type: 'text', text: '[meter] turn 1 step 1 | context 79,000 / 1,048,576 tokens | step 10s (turn 10s).' }],
        source: { kind: 'step-meter', form: 'notice', summary: 'step meter' },
      },
      now - 39_900,
      4,
    ),
    sessionEvent('step/end', { turn: 1, step: 2 }, now - 30_000, 5),
    sessionEvent('turn/end', { turn: 1, reason: { kind: 'completed' } }, now - 29_900, 6),
    sessionEvent('turn/start', { turn: 2 }, now - 1_000, 7),
    sessionEvent('step/start', { turn: 2, step: 1 }, now - 900, 8),
  ]

  // Fresh Session instance simulating ACP `session/load` / process restart (empty WeakMap)
  const resumedSession = { id: 'session-resumed', seq: log.length, eventAt: index => log[index] }
  const { ctx, emit, waterfall } = fakeContext()
  ctx.sessionProjections = {
    snapshot: () => ({ asOfSeq: resumedSession.seq, values: { contextPressure: { projectedTokens: projected, contextWindow: 1_048_576 } } }),
  }
  ctx.tokenMeter = emptyMeter
  apply(ctx)

  // Turn 2 Step 1 should recover and deliver the held Turn 1 Step 2 meter with +5,000 delta
  const d1 = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(resumedSession), turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'u2', role: 'user', content: [] }] }),
  )
  assert.equal(d1.messages.length, 2)
  const line1 = d1.messages[1].content[0].text
  assert.match(line1, /\[meter\] turn 1 step 2/)
  assert.ok(line1.includes('context 84,000 (+5,000) / 1,048,576 tokens'), `unexpected line: ${line1}`)
  assert.ok(line1.includes('step 10s (turn 20s)'), `unexpected timing: ${line1}`)

  // Turn 2 Step 1 closes -> Turn 2 Step 2 should compute delta against 84,000
  projected = 86_500
  const t2s1End = sessionEvent('step/end', { turn: 2, step: 1 }, now, 9)
  log.push(t2s1End)
  resumedSession.seq = log.length
  await emit('session/event', resumedSession, t2s1End)

  const d2 = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(resumedSession), turn: 2, step: 2 },
    async () => ({ kind: 'enter', messages: [{ id: 'u3', role: 'user', content: [] }] }),
  )
  assert.equal(d2.messages.length, 2)
  assert.ok(d2.messages[1].content[0].text.includes('context 86,500 (+2,500) / 1,048,576 tokens'))
})

test('resumed session with already-delivered meter does not re-inject on next turn', async () => {
  const now = 1_700_000_000_000
  const log = [
    sessionEvent('turn/start', { turn: 1 }, now - 20_000, 0),
    sessionEvent('step/start', { turn: 1, step: 1 }, now - 20_000, 1),
    sessionEvent('step/end', { turn: 1, step: 1 }, now - 15_000, 2),
    sessionEvent(
      'user/message',
      {
        id: 'm-1',
        role: 'user',
        content: [{ type: 'text', text: '[meter] turn 1 step 1 | context 12,000 / 1,048,576 tokens.' }],
        source: { kind: 'step-meter', form: 'notice', summary: 'step meter' },
      },
      now - 14_900,
      3,
    ),
  ]
  const resumedSession = { id: 'session-already-delivered', seq: log.length, eventAt: index => log[index] }
  const { ctx, waterfall } = fakeContext()
  apply(ctx)

  const decision = await waterfall(
    'agent/pre-step',
    { agent: fakeAgent(resumedSession), turn: 2, step: 1 },
    async () => ({ kind: 'enter', messages: [{ id: 'w', role: 'user', content: [] }] }),
  )
  assert.equal(decision.messages.length, 1)
})
