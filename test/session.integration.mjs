/**
 * Real multi-step integration test for `dsh-step-meter`.
 *
 * This is not a mock simulation. It boots the actual DSH Host service stack —
 * the real `Session` log, the real `sessionProjections` registry, the real
 * `TokenMeter`, the real `VectorTools`/`SystemPrompt`, and the real
 * `AgentLoop` driver — and registers the plugin exactly as the profile row
 * would. The only stand-in is the provider adapter, which emits scripted
 * chunks with real usage numbers.
 *
 * It then runs one turn that spans three steps:
 *
 *   step 1  text + a `probe` tool call          (ends the step)
 *   step 2  another `probe` call                (ends the step)
 *   step 3  plain text, no tools                (closes the turn)
 *
 * and asserts that the request built for step 2 really carried a non-empty
 * `[meter]` line with context and total in/out figures — i.e. that the
 * injection happened against live projections, not a fixture.
 *
 * Run it through the Desktop runtime so ASAR-hosted packages resolve:
 *
 *   node scripts/run-in-dsh.mjs test/session.integration.mjs
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(
  'C:/Users/zyggo/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json',
)

const { Context } = require('@deepseek-ai/cordis')
const { SessionId } = require('@deepseek-ai/dsh-session')
const { Session } = require('@deepseek-ai/dsh-session')
const { SessionProjectionRegistry } = require('@deepseek-ai/dsh-session-projection')
const { TokenMeter } = require('@deepseek-ai/dsh-token-meter')
const { SystemPrompt } = require('@deepseek-ai/dsh-system-prompt')
const { ToolsService } = require('@deepseek-ai/dsh-tools')
let toolRegistryNative
try {
  toolRegistryNative = require('@deepseek-ai/dsh-tool-registry-native')
} catch {
  // Older DSH releases bundle the native tool registry inside ToolsService.
}
const { AgentRegistry } = require('@deepseek-ai/dsh-agent')
const { AgentLoop } = require('@deepseek-ai/dsh-agent-loop')
const { LlmAdapter, LlmRuntime } = require('@deepseek-ai/dsh-llm')
const { SessionStore } = require('@deepseek-ai/dsh-session')
const nativeExecutor = require('@deepseek-ai/dsh-tool-executor-native')

const plugin = await import('../index.js')

const CONTEXT_WINDOW = 272000

/**
 * Split an assembled request into the roles the adapter sees, so a test can
 * find the `[meter]` line among ordinary history.
 * @param {object[]} messages - request messages.
 * @returns {string[]} each message's joined text.
 */
function texts(messages) {
  return messages.map(message =>
    (message.content ?? []).filter(block => block.type === 'text').map(block => block.text).join(''))
}

/**
 * A real meter *line*, as the plugin injects it — not merely any text that
 * mentions `[meter]`.
 *
 * The plugin's one-sentence system prompt also contains the token `[meter]`,
 * so a bare `includes('[meter]')` would count the prompt as a delivered line
 * and make the first-step assertion fail on a correct plugin. Lines always
 * start with `[meter]` and carry a position, so anchor on that.
 * @param {string} text - a joined request.
 * @returns {string[]} the meter lines it contains.
 */
function meterLines(text) {
  return text.split('\n').filter(line => /^\[meter\](?:\s|$)/.test(line.trimStart()))
}

/**
 * A scripted provider: each call returns the next programmed turn, and reports
 * usage that grows the way a real multi-step turn does.
 */
class ScriptedAdapter extends LlmAdapter {
  /** @type {object[]} programmed responses. */
  responses = []
  /** @type {string[][]} the message texts of every request, in call order. */
  requests = []

  /**
   * Advertise a route capacity, the way a real provider does. Without one the
   * `contextPressure` projection has no denominator and the meter must omit it.
   * @param {string} provider - the route.
   * @param {string} model - the model id.
   * @returns {Promise<object>} resolved model info.
   */
  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: CONTEXT_WINDOW },
    }
  }

  /**
   * Streaming entry point: emits the next scripted response.
   * @param {object} options - the assembled request.
   * @returns {AsyncIterable<object>} chunks.
   */
  async *stream(options) {
    this.requests.push(texts(options.messages))
    const response = this.responses.shift()
    if (response === undefined) throw new Error('scripted adapter ran out of responses')

    let index = 0
    for (const block of response.blocks) {
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'text') {
        yield { type: 'text-delta', index, text: block.text }
      } else {
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
      }
      yield { type: 'block-end', index, block }
      index += 1
    }
    yield { type: 'usage', usage: response.usage }
    yield { type: 'finish', reason: response.finish }
  }
}

/**
 * Register one trivial tool so a step can end on a tool call.
 * @param {object} ctx - the boot context.
 */
function registerProbeTool(ctx) {
  ctx.tools.register({
    name: 'probe',
    description: 'Return a fixed acknowledgement.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute() {
      return 'probe ok'
    },
  })
}

/**
 * Boot the service stack the plugin and the loop need.
 * @returns {Promise<object>} the live context and its services.
 */
async function boot() {
  const root = new Context()
  const ctx = root

  // Order matters: each service injects the one before it.
  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(SessionStore)
  ctx.plugin(TokenMeter)
  ctx.plugin(SystemPrompt)
  ctx.plugin(ToolsService)
  if (toolRegistryNative) ctx.plugin(toolRegistryNative)
  ctx.plugin(AgentRegistry)
  ctx.plugin(LlmRuntime)
  ctx.plugin(AgentLoop, { agents: [] })
  // The loop needs an executor to dispatch the step's tool batch.
  ctx.plugin(nativeExecutor)

  // Wait for the stack to settle: every service initialises asynchronously.
  await new Promise(resolve => setTimeout(resolve, 250))

  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)
  registerProbeTool(ctx)

  // The plugin under test, mounted exactly as its profile row mounts it.
  const pluginCtx = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply }, {})

  return { ctx, adapter, pluginCtx }
}

const { ctx, adapter } = await boot()

// ---- one turn, three steps ----------------------------------------------

adapter.responses = [
  // Step 1: a text preamble plus a tool call, so the step ends on a call.
  {
    blocks: [
      { type: 'text', text: 'Checking the workspace first.' },
      { type: 'tool-call', id: 'call-1', name: 'probe', arguments: '{}' },
    ],
    usage: {
      inputTokens: 1100,
      outputTokens: 120,
      cacheReadTokens: 40000,
      cacheWriteTokens: 0,
      totalTokens: 41220,
    },
    finish: { kind: 'tool-calls' },
  },
  // Step 2: another tool call, so a third step opens.
  {
    blocks: [
      { type: 'text', text: 'One more check.' },
      { type: 'tool-call', id: 'call-2', name: 'probe', arguments: '{}' },
    ],
    usage: {
      inputTokens: 2100,
      outputTokens: 210,
      cacheReadTokens: 80000,
      cacheWriteTokens: 0,
      totalTokens: 82310,
    },
    finish: { kind: 'tool-calls' },
  },
  // Step 3: no tools, so the turn closes.
  {
    blocks: [{ type: 'text', text: 'All done.' }],
    usage: {
      inputTokens: 3100,
      outputTokens: 300,
      cacheReadTokens: 120000,
      cacheWriteTokens: 0,
      totalTokens: 123400,
    },
    finish: { kind: 'stop' },
  },
]

const { agent } = await ctx.agents.create({
  sessionId: SessionId('step-meter-integration'),
  agentOptions: { provider: 'scripted', model: 'scripted-model' },
})

// The turn needs a waking prompt; `followup` opens one, `inject` would wait
// forever for a turn nobody started.
const live = ctx.agents.get(SessionId('step-meter-integration'))
assert.ok(live !== undefined, 'the agent is published in the registry')
live.followup({
  id: 'wake-1',
  role: 'user',
  content: [{ type: 'text', text: 'run the probe twice, then stop' }],
  source: { kind: 'user' },
})

await agent.whenIdle()

// ---- assertions ---------------------------------------------------------

const session = ctx.sessions.get(SessionId('step-meter-integration'))
assert.ok(session !== undefined, 'the session exists')

const log = session.snapshotEvents(0, session.seq)
const steps = log.filter(event => event.type === 'step/end')
assert.equal(steps.length, 3, 'the turn really ran three steps')
assert.deepEqual(
  steps.map(event => event.data.step),
  [1, 2, 3],
  'the steps are numbered 1..3 within one turn',
)
assert.equal(steps[0].data.turn, steps[2].data.turn, 'all three steps belong to the same turn')

// The model's own view: exactly one meter line before step 2 and before step 3,
// and none before step 1 (nothing had closed yet).
assert.equal(adapter.requests.length, 3, 'three model requests were made')

const step1Text = adapter.requests[0].join('\n')
assert.equal(meterLines(step1Text).length, 0, 'the first step of the session receives no meter')

const step2Text = adapter.requests[1].join('\n')
const step3Text = adapter.requests[2].join('\n')
assert.equal(meterLines(step2Text).length, 1, 'the second step receives exactly one meter line')
assert.equal(meterLines(step3Text).length, 2, 'the third step receives exactly two meter lines')

// Each closed step contributes exactly one line, and lines stay in history
// afterwards: step 2's prompt carries step 1's line, step 3's carries both.
assert.equal(step2Text.match(/\[meter\] turn /g).length, 1, 'one closed step, one line')
assert.equal(step3Text.match(/\[meter\] turn /g).length, 2, 'two closed steps, two lines')
assert.equal(step3Text.match(/\[meter\] turn 1 step 1 /g).length, 1, 'step 1 is reported once')
assert.equal(step3Text.match(/\[meter\] turn 1 step 2 /g).length, 1, 'step 2 is reported once')

const meter2 = meterLines(step2Text).at(-1)
const meter3 = meterLines(step3Text).at(-1)
console.log('\n--- the meter line the model actually received ---')
console.log('step 2 prompt:', meter2)
console.log('step 3 prompt:', meter3)

// Step 2's meter describes step 1, and it is measured, not a placeholder.
assert.match(meter2, /^\[meter\] turn 1 step 1 \|/)
assert.match(meter2, /context [\d,]+ \/ 272,000 tokens/, 'context occupancy came from the live projection')
assert.match(meter2, /total in [\d,]+/, 'cumulative input came from the live tokenUsage projection')
assert.match(meter2, /out [\d,]+/, 'cumulative output came from the live tokenUsage projection')
assert.match(meter2, /step \d+s/, 'a step duration was measured')

// Step 3's meter describes step 2 and reports strictly larger totals, which is
// only true if it re-read live projections rather than replaying a cached line.
assert.match(meter3, /^\[meter\] turn 1 step 2 \|/)
const inputOf = line => Number(line.match(/total in ([\d,]+)/)[1].replaceAll(',', ''))
const outputOf = line => Number(line.match(/out ([\d,]+)/)[1].replaceAll(',', ''))
assert.ok(inputOf(meter3) > inputOf(meter2), 'cumulative input grew between steps')
assert.ok(outputOf(meter3) > outputOf(meter2), 'cumulative output grew between steps')

// The reported total is the sum of DSH's disjoint buckets, so the cached share
// it qualifies can never exceed it. Checked against the real provider usage the
// scripted adapter reported, not a fixture: this is the invariant the earlier
// `total in 1,100 (cached 40,000)` reading violated.
//
// The cumulative figure is reconstructed at the exact cut a meter line was
// measured at — the end of the step it reports — because the projection's
// present value also includes steps that closed later.
const usageThrough = step => {
  const totals = { uncached: 0, cacheRead: 0, cacheWrite: 0 }
  for (const event of log) {
    if (event.type !== 'assistant/message') continue
    if (event.data.step > step) continue
    if (event.data.turn !== 1) continue
    const usage = event.data.usage
    if (usage === undefined) continue
    totals.uncached += usage.inputTokens ?? 0
    totals.cacheRead += usage.cacheReadTokens ?? 0
    totals.cacheWrite += usage.cacheWriteTokens ?? 0
  }
  return totals.uncached + totals.cacheRead + totals.cacheWrite
}

assert.equal(inputOf(meter2), usageThrough(1), 'total in equals uncached + cacheRead + cacheWrite')
assert.equal(inputOf(meter3), usageThrough(2), 'total in equals uncached + cacheRead + cacheWrite')

const cachedOf = line => {
  const match = line.match(/\(cached ([\d,]+)\)/)
  return match === null ? 0 : Number(match[1].replaceAll(',', ''))
}
for (const line of [meter2, meter3]) {
  assert.ok(
    cachedOf(line) <= inputOf(line),
    `cached (${cachedOf(line)}) must not exceed total in (${inputOf(line)})`,
  )
}
// The cache is the bulk of this fixture's prompt traffic, so the old
// uncached-only figure would have been far smaller than its own parenthetical.
assert.ok(cachedOf(meter2) > 0 && inputOf(meter2) > cachedOf(meter2) * 0.5)

// The context figure must be real: the projection reports the prompt the next
// request would carry, which cannot be zero after a tool-using step.
const contextOf = line => Number(line.match(/context ([\d,]+)/)[1].replaceAll(',', ''))
assert.ok(contextOf(meter2) > 0, 'the context figure is non-empty')
assert.ok(contextOf(meter3) > 0, 'the context figure is non-empty')

// The injected line is a real committed user message, in a notice form.
const meterMessages = log.filter(event =>
  event.type === 'user/message'
  && typeof event.data?.source?.kind === 'string'
  && event.data.source.kind === 'step-meter')
assert.equal(meterMessages.length, 2, 'two meter messages were committed to the log')
assert.equal(meterMessages[0].data.source.form, 'notice')
assert.equal(meterMessages[0].data.source.summary, 'step meter')
assert.equal(meterMessages[0].data.role, 'user')

// Nothing else was touched: no tool named by the plugin, no prompt section.
assert.equal(ctx.tools.get('step-meter'), undefined, 'the plugin registers no tool')
const toolNames = (typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas() : ctx.tools.getAll()).map(schema => schema.name)
assert.deepEqual(toolNames, ['probe'], 'the tool surface is unchanged')

// ---- the log survives a reload ------------------------------------------

// A custom `source.kind` is legal only if a stored session can be reopened.
// `Session.create` runs the same seed validation a cold load does, so this
// fails loudly if the injected message shape were not durable.
const restored = Session.create(
  SessionId('step-meter-reloaded'),
  log.map(event => ({ ...event })),
  undefined,
  0,
)
// `Session.create` appends one seed-end marker of its own, so the reloaded log
// is exactly the committed one plus that marker.
assert.equal(restored.seq, log.length + 1, 'every committed event round-trips')
assert.deepEqual(
  restored.snapshotEvents(0, log.length).map(event => event.type),
  log.map(event => event.type),
  'the reloaded prefix is the committed log, event for event',
)
const restoredText = restored.deriveMessages().flatMap(message =>
  (message.content ?? []).filter(block => block.type === 'text').map(block => block.text))
assert.ok(
  restoredText.some(text => text.startsWith('[meter] turn 1 step 1')),
  'the meter lines survive a reload',
)
console.log('ok - the log reloads with the injected meter messages')

// ---- the slot survives a turn boundary ----------------------------------

// A line measured on the last step of a turn has no next step in that turn;
// it must be delivered at the first step of the following turn instead.
const { ctx: ctx2, adapter: adapter2 } = await boot()
const agentId = SessionId('step-meter-boundary')

adapter2.responses = [
  {
    blocks: [{ type: 'text', text: 'first turn done' }],
    usage: { inputTokens: 900, outputTokens: 90, cacheReadTokens: 10000, totalTokens: 10990 },
    finish: { kind: 'stop' },
  },
  {
    blocks: [{ type: 'text', text: 'second turn done' }],
    usage: { inputTokens: 1900, outputTokens: 190, cacheReadTokens: 20000, totalTokens: 22090 },
    finish: { kind: 'stop' },
  },
]

const { agent: agent2 } = await ctx2.agents.create({
  sessionId: agentId,
  agentOptions: { provider: 'scripted', model: 'scripted-model' },
})
ctx2.agents.get(agentId).followup({
  id: 'wake-a',
  role: 'user',
  content: [{ type: 'text', text: 'first question' }],
  source: { kind: 'user' },
})
await agent2.whenIdle()

// Turn 1 closed. Nothing consumed its line, because no step followed.
assert.equal(adapter2.requests.length, 1, 'turn 1 made one request')
assert.equal(meterLines(adapter2.requests[0].join('\n')).length, 0, 'no meter during the very first step')

ctx2.agents.get(agentId).followup({
  id: 'wake-b',
  role: 'user',
  content: [{ type: 'text', text: 'second question' }],
  source: { kind: 'user' },
})
await agent2.whenIdle()

assert.equal(adapter2.requests.length, 2, 'turn 2 made one request')
const turn2Text = adapter2.requests[1].join('\n')
assert.equal(turn2Text.includes('[meter] turn 1 step 1'), true, 'the held line was delivered in the next turn')
assert.match(turn2Text, /\[meter\] turn 1 step 1 \|/, 'it still reports the step it measured')
console.log('ok - a line measured at a turn boundary is delivered in the next turn')

// ---- the empty-wake guard, against the real loop ------------------------

// A turn opened with no waking message spends no model call. The plugin must
// not turn that into one.
const { ctx: ctx3, adapter: adapter3 } = await boot()
const idleId = SessionId('step-meter-empty-wake')
adapter3.responses = [
  {
    blocks: [{ type: 'text', text: 'done' }],
    usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0, totalTokens: 55 },
    finish: { kind: 'stop' },
  },
]
const { agent: agent3 } = await ctx3.agents.create({
  sessionId: idleId,
  agentOptions: { provider: 'scripted', model: 'scripted-model' },
})
await agent3.whenIdle()
assert.equal(adapter3.requests.length, 0, 'an agent with no wake spends no model call')
const idleSession = ctx3.sessions.get(idleId)
const idleLog = idleSession.snapshotEvents(0, idleSession.seq)
assert.equal(
  idleLog.filter(event => event.type === 'step/end').length,
  0,
  'no step ever opened',
)
console.log('ok - an empty wake still spends no model call')

console.log('\nall live multi-step integration checks passed')
console.log('requests observed:', adapter.requests.length, '| steps:', steps.length)
process.exit(0)
