import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { AgentRuntime } from '../src/modules/agent/runtime/agent-runtime.js'
import { AgentError } from '../src/modules/agent/runtime/agent-state.js'
import type { AgentModel, FinalAnswer } from '../src/modules/agent/runtime/agent-context.js'
import type { LoopOptions } from '../src/modules/agent/runtime/agent-loop.js'
import { retryAfterMs, retryDelay } from '../src/modules/agent/runtime/governance/retry-policy.js'
import { ToolRegistry } from '../src/modules/agent/tools/tool-registry.js'
import { ToolExecutor } from '../src/modules/agent/tools/tool-executor.js'

function setup(model: AgentModel<FinalAnswer>, options: Partial<LoopOptions> = {}) {
  const controller = new AbortController()
  const registry = options.registry ?? new ToolRegistry()
  const runtime = new AgentRuntime<FinalAnswer>(
    { userId: 'u', runId: 'r', conversationId: 'c', signal: controller.signal }, [], model,
    { registry, maxSteps: 8, publicResult: (_, value) => Number(value),
      executor: new ToolExecutor(registry, { logError() {} }), retry: { baseMs: 1 }, ...options },
  )
  return { controller, runtime }
}
const ok = { content: 'ok', usage: { promptTokens: 500, completionTokens: 100, totalTokens: 600 } }
const temporary = () => new AgentError('LLM_REQUEST_FAILED', true)

test('temporary network failure retries without advancing the loop', async () => {
  let n = 0
  const { runtime } = setup(async () => {
    if (!n++) throw temporary()
    return ok
  })
  await runtime.run()
  assert.equal(runtime.state.modelCalls, 2)
  assert.equal(runtime.state.currentStep, 1)
})

test('Retry-After seconds, date and ceiling', () => {
  assert.equal(retryAfterMs('2'), 2000)
  assert.equal(retryAfterMs('Thu, 01 Jan 1970 00:00:00 GMT'), 0)
  assert.equal(retryDelay(3, { maxWaitMs: 2000 }, 2000), 2000)
  assert.equal(retryDelay(0, { maxWaitMs: 10 }, 100), null)
  assert.ok(retryDelay(8, { maxWaitMs: 100 })! <= 100)
})

test('each retry consumes call budget', async () => {
  const { runtime } = setup(async () => { throw temporary() }, { limits: { maxModelCalls: 2 } })
  await assert.rejects(runtime.run(), /BUDGET_EXCEEDED/)
  assert.equal(runtime.state.modelCalls, 2)
})

test('attempt deadline aborts even if the provider does not settle', async () => {
  let signal!: AbortSignal
  const { runtime } = setup((_, s) => { signal = s; return new Promise<never>(() => {}) },
    { retry: { modelTimeoutMs: 20 } })
  await assert.rejects(runtime.run(), /LLM_TIMEOUT/)
  assert.equal(signal.aborted, true)
  assert.equal(runtime.state.status, 'FAILED')
  assert.equal(runtime.state.modelCalls, 1)
})

test('abort while waiting for Retry-After', async () => {
  const { runtime, controller } = setup(async () => { throw new AgentError('LLM_REQUEST_FAILED', true, 4000) })
  const pending = runtime.run()
  setTimeout(() => controller.abort(), 15)
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(runtime.state.error, 'AGENT_CANCELLED')
  assert.equal(runtime.state.modelCalls, 1)
})

for (const limits of [{ maxInputTokens: 400 }, { maxOutputTokens: 99 }, { maxTotalTokens: 600 },
  { maxCostUsd: 0.0005, inputUsdPerMillion: 1, outputUsdPerMillion: 2 }]) {
  test('budget stops on actual usage ' + JSON.stringify(limits), async () => {
    const { runtime } = setup(async () => ok, { limits })
    await assert.rejects(runtime.run(), /BUDGET_EXCEEDED/)
    assert.equal(runtime.state.budget?.source, 'actual')
    assert.equal(runtime.state.usage?.totalTokens, 600)
    if (limits.maxCostUsd) assert.equal(runtime.state.budget?.costUsd, 0.0007)
  })
}

test('preflight blocks oversized input', async () => {
  const { runtime } = setup(async () => ok, { limits: { maxInputTokens: 1 } })
  await assert.rejects(runtime.run(), /BUDGET_EXCEEDED/)
  assert.equal(runtime.state.modelCalls, 0)
})

function toolFixture(execute: () => Promise<number>, options: Partial<LoopOptions> = {}, write = false) {
  const registry = new ToolRegistry()
  let turns = 0
  registry.register({ name: 'test', description: 'fixture', parameters: z.object({ a: z.number(), b: z.number() }),
    metadata: { executionType: write ? 'WRITE' : 'READ', timeoutMs: 100 }, execute })
  return setup(async () => {
    if (++turns > 4) return ok
    return { content: null, calls: [{ name: 'test', id: String(turns),
      arguments: turns % 2 ? '{"a":1,"b":2}' : '{"b":2, "a":1}' }] }
  }, { registry, ...options }).runtime
}

test('same arguments in different order and identical results', async () => {
  const runtime = toolFixture(async () => 1, { guard: { maxRepeatedCalls: 2 } })
  await assert.rejects(runtime.run(), /LOOP_DETECTED/)
  assert.equal(runtime.state.toolCalls.length, 2)
  assert.equal(runtime.state.messages.at(-1)?.role, 'tool')
})

test('changing results permit polling and mixed usage stays labelled', async () => {
  let counter = 0
  const runtime = toolFixture(async () => ++counter, { guard: { maxRepeatedCalls: 2 } })
  await runtime.run()
  assert.equal(counter, 4)
  assert.equal(runtime.state.budget?.source, 'mixed')
  assert.ok(runtime.state.budget!.tokens.totalTokens > 600)
  assert.equal(runtime.state.usage, null)
})

test('stop on consecutive read failures', async () => {
  const runtime = toolFixture(async () => { throw Error() }, { guard: { maxConsecutiveFailures: 2 } })
  await assert.rejects(runtime.run(), /LOOP_DETECTED/)
  assert.equal(runtime.state.modelCalls, 2)
})

test('tool count caps further dispatch', async () => {
  const runtime = toolFixture(async () => 1, { limits: { maxToolCalls: 1 } })
  await assert.rejects(runtime.run(), /BUDGET_EXCEEDED/)
  assert.equal(runtime.state.toolCalls.length, 1)
})

test('failed write cannot replay and commit status is unknown', async () => {
  let n = 0
  const runtime = toolFixture(async () => { n++; throw Error() }, {}, true)
  await assert.rejects(runtime.run(), /TOOL_EXECUTION_FAILED/)
  assert.equal(n, 1)
  assert.equal(runtime.state.toolCalls[0].result?.writeStatus, 'UNKNOWN')
})

test('identical successful write cannot replay', async () => {
  let n = 0
  const runtime = toolFixture(async () => ++n, {}, true)
  await assert.rejects(runtime.run(), /LOOP_DETECTED/)
  assert.equal(n, 1)
})

test('uncooperative write timeout never implies rollback', async () => {
  const runtime = toolFixture(async () => new Promise<never>(() => {}), {}, true)
  await assert.rejects(runtime.run(), /TOOL_TIMEOUT/)
  assert.equal(runtime.state.toolCalls[0].result?.writeStatus, 'UNKNOWN')
})

test('parallel batch cannot bypass duplicate guard', async () => {
  let n = 0
  const registry = new ToolRegistry()
  registry.register({ name: 'read', description: 'fixture', parameters: z.object({}),
    metadata: { executionType: 'READ', parallelSafe: true }, execute: async () => { n++; return 1 } })
  const calls = ['a', 'b', 'c', 'd'].map(id => ({ id, name: 'read', arguments: '{}' }))
  const { runtime } = setup(async () => ({ content: null, calls }), { registry, guard: { maxRepeatedCalls: 2 } })
  await assert.rejects(runtime.run(), /LOOP_DETECTED/)
  assert.equal(n, 2)
  assert.equal(runtime.state.messages.filter(m => m.role === 'tool').length, 4)
})

test('run deadline interrupts backoff', async () => {
  const { runtime } = setup(async () => { throw new AgentError('LLM_REQUEST_FAILED', true, 4000) },
    { runTimeoutMs: 25 })
  await assert.rejects(runtime.run(), /AGENT_RUN_TIMEOUT/)
  assert.equal(runtime.state.modelCalls, 1)
})

test('model receives remaining output allowance and truncated text never becomes a final answer', async () => {
  let cap: number | undefined
  const { runtime } = setup(async (_, __, ___, limit) => {
    cap = limit
    return { ...ok, truncated: true }
  }, { limits: { maxOutputTokens: 120 } })
  await assert.rejects(runtime.run(), /BUDGET_EXCEEDED/)
  assert.equal(cap, 120)
  assert.equal(runtime.state.messages.length, 0)
})

test('explicit cancellation propagates to the model without cancelling the parent', async () => {
  let child!: AbortSignal
  const { runtime, controller } = setup((_, signal) => {
    child = signal
    return new Promise<never>(() => {})
  })
  const pending = runtime.run()
  runtime.cancel()
  runtime.cancel()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(runtime.state.status, 'CANCELLED')
  assert.equal(runtime.state.error, 'AGENT_CANCELLED')
  assert.equal(child.aborted, true)
  assert.equal(controller.signal.aborted, false)
})
