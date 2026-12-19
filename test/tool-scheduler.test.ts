import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { AgentRuntime } from '../src/modules/agent/runtime/agent-runtime.js'
import type { AgentMessage } from '../src/modules/agent/runtime/agent-context.js'
import { ToolRegistry } from '../src/modules/agent/tools/tool-registry.js'
import { ToolExecutor } from '../src/modules/agent/tools/tool-executor.js'
import type { ToolMetadata } from '../src/modules/agent/tools/tool.types.js'
import { toOpenAIMessages } from '../src/modules/llm/openai-tools.js'

const read: ToolMetadata = { parallelSafe: true, executionType: 'READ' }
type Job = {
  meta?: ToolMetadata
  run?: (signal: AbortSignal) => Promise<number>
}
function fixture(jobs: Job[], maxConcurrency = 2, runTimeoutMs = 3000) {
  const registry = new ToolRegistry()
  const parent = new AbortController()
  const trace: string[] = []
  const stats = { active: 0, peak: 0 }
  const history: AgentMessage[][] = []
  const signals: AbortSignal[] = []
  const calls = jobs.map(({ meta, run }, i) => {
    const name = 't' + i
    registry.register({
      name, description: 'fixture', metadata: meta, parameters: z.strictObject({}),
      execute: async (_, ctx) => {
        trace.push('start' + i)
        stats.active++
        stats.peak = Math.max(stats.active, stats.peak)
        try {
          if (run) return await run(ctx.signal)
          await delay(5, undefined, { signal: ctx.signal })
          return i
        } finally {
          stats.active--
          trace.push('end' + i)
        }
      },
    })
    return { name, id: 'id-' + i, arguments: '{}' }
  })
  const runtime = new AgentRuntime<{ content: string }>(
    { runId: 'r', conversationId: 'c', userId: 'u', signal: parent.signal },
    [{ role: 'user', content: 'test' }],
    async (messages, signal) => {
      signals.push(signal)
      history.push(messages)
      if (history.length === 1) return { content: null, calls }
      return { content: 'final' }
    },
    { registry, executor: new ToolExecutor(registry, { logError: () => {} }),
      maxConcurrency, runTimeoutMs, maxSteps: 4, publicResult: (_, value) => z.number().parse(value) },
  )
  function results() {
    const messages = history[1] ?? runtime.state.messages
    const wire = toOpenAIMessages(messages)
    assert.equal(wire[1].role, 'assistant')
    assert.deepEqual(wire[1].tool_calls?.map(c => c.id), calls.map(c => c.id))
    const replies = wire.filter(item => item.role === 'tool')
    assert.deepEqual(replies.map(item => item.tool_call_id), calls.map(c => c.id))
    return replies.map(item => JSON.parse(String(item.content)))
  }
  return { runtime, trace, stats, history, results, parent, registry, signals }
}

const fail = async () => { throw new Error('internal-secret') }
const wait = (signal: AbortSignal) => delay(1500, 1, { signal })

test('independent reads overlap and out-of-order completions preserve IDs and data', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = fixture([
    { meta: read, run: async () => { await gate; return 11 } },
    { meta: read, run: async () => { release(); return 22 } },
  ])
  await f.runtime.run()
  assert.equal(f.stats.peak, 2)
  assert.deepEqual(f.trace, ['start0', 'start1', 'end1', 'end0'])
  assert.deepEqual(f.results().map(r => r.data), [11, 22])
  assert.deepEqual(f.runtime.state.toolCalls.map(t => t.callId), ['id-0', 'id-1'])
})

test('missing or incomplete policy serializes', async () => {
  const f = fixture([{}, { meta: { parallelSafe: true } }, { meta: { executionType: 'READ' } }])
  await f.runtime.run()
  assert.equal(f.stats.peak, 1)
  assert.deepEqual(f.trace, ['start0', 'end0', 'start1', 'end1', 'start2', 'end2'])
})

test('one success and one failure return together', async () => {
  const f = fixture([{ meta: read }, { meta: read, run: fail }])
  await f.runtime.run()
  assert.equal(f.results()[0].data, 0)
  assert.equal(f.results()[1].error.code, 'TOOL_EXECUTION_FAILED')
  assert.equal(f.history.length, 2)
  assert.doesNotMatch(JSON.stringify(f.history), /internal-secret/)
})

test('all failed reads are visible to the next decision', async () => {
  const f = fixture([{ meta: read, run: fail }, { meta: read, run: fail }])
  await f.runtime.run()
  assert.deepEqual(f.results().map(r => r.success), [false, false])
  assert.equal(f.runtime.state.status, 'COMPLETED')
})

test('a failed middle read does not discard either successful sibling', async () => {
  const f = fixture([{ meta: read }, { meta: read, run: fail }, { meta: read }])
  await f.runtime.run()
  assert.deepEqual(f.results().map(r => r.success), [true, false, true])
})

test('queue of seven uses at most two workers and runs every job once', async () => {
  const f = fixture(Array.from({ length: 7 }, () => ({ meta: read })))
  await f.runtime.run()
  assert.equal(f.stats.peak, 2)
  assert.equal(f.trace.length, 14)
  assert.deepEqual(f.results().map(r => r.data), [0, 1, 2, 3, 4, 5, 6])
})

test('writes are exclusive barriers even when marked parallelSafe', async () => {
  const f = fixture([{ meta: read }, { meta: read }, { meta: { executionType: 'WRITE', parallelSafe: true } },
    { meta: { executionType: 'WRITE' } }, { meta: read }])
  await f.runtime.run()
  assert.deepEqual(f.trace.slice(4), ['start2', 'end2', 'start3', 'end3', 'start4', 'end4'])
})

test('dependencies wait for successful prerequisites and fail closed when absent', async () => {
  const f = fixture([{ meta: read }, { meta: { ...read, dependsOn: ['t0'] } },
    { meta: { ...read, dependsOn: ['missing'] } }])
  await f.runtime.run()
  assert.deepEqual(f.trace, ['start0', 'end0', 'start1', 'end1'])
  assert.equal(f.results()[2].error.code, 'DEPENDENCY_FAILED')
  assert.equal(f.runtime.state.toolCalls.length, 2)
})

test('a failed prerequisite prevents its dependent write', async () => {
  const f = fixture([{ meta: read, run: fail }, { meta: { executionType: 'WRITE', dependsOn: ['t0'] } }])
  await f.runtime.run()
  assert.deepEqual(f.trace, ['start0', 'end0'])
  assert.equal(f.results()[1].error.code, 'DEPENDENCY_FAILED')
})

test('individual timeout leaves the other results intact', async () => {
  const f = fixture([{ meta: read }, { meta: { ...read, timeoutMs: 30 }, run: wait }, { meta: read }])
  await f.runtime.run()
  assert.deepEqual(f.results().map(r => r.success), [true, false, true])
  assert.equal(f.results()[1].error.code, 'TOOL_TIMEOUT')
  assert.equal(f.parent.signal.aborted, false)
})

test('external cancellation aborts active tools and skips queued calls', async () => {
  const f = fixture([{ meta: read, run: wait }, { meta: read, run: async signal => {
    f.parent.abort()
    return wait(signal)
  } }, { meta: read }])
  await assert.rejects(f.runtime.run(), { name: 'AbortError' })
  assert.equal(f.runtime.state.status, 'CANCELLED')
  assert.deepEqual(f.results().map(r => r.error.code), ['TOOL_CANCELLED', 'TOOL_CANCELLED', 'NOT_EXECUTED'])
  assert.equal(f.stats.active, 0)
  assert.equal(f.history.length, 1)
})

test('permission failure stops the batch and prevents further model requests', async () => {
  const f = fixture([{ meta: read, run: wait }, { meta: { ...read, permissions: ['admin'] } }, { meta: read }])
  await assert.rejects(f.runtime.run(), /PERMISSION_DENIED/)
  assert.equal(f.runtime.state.error, 'PERMISSION_DENIED')
  assert.deepEqual(f.results().map(r => r.error.code), ['TOOL_CANCELLED', 'PERMISSION_DENIED', 'NOT_EXECUTED'])
  assert.equal(f.history.length, 1)
  assert.equal(f.stats.active, 0)
})

test('agent deadline interrupts running reads without aborting the parent', async () => {
  const f = fixture([{ meta: read, run: wait }, { meta: read, run: wait }, { meta: read }], 2, 40)
  await assert.rejects(f.runtime.run(), /AGENT_RUN_TIMEOUT/)
  assert.equal(f.runtime.state.error, 'AGENT_RUN_TIMEOUT')
  assert.equal(f.runtime.state.status, 'FAILED')
  assert.equal(f.parent.signal.aborted, false)
  assert.equal(f.results()[2].error.code, 'NOT_EXECUTED')
  assert.equal(f.stats.active, 0)
})

test('agent deadline also bounds an uncooperative model', async () => {
  const registry = new ToolRegistry()
  const runtime = new AgentRuntime(
    { runId: 'r', userId: 'u', conversationId: 'c', signal: new AbortController().signal },
    [], () => new Promise<never>(() => {}),
    { registry, executor: new ToolExecutor(registry), maxSteps: 2, runTimeoutMs: 30, publicResult: () => null },
  )
  await assert.rejects(runtime.run(), /AGENT_RUN_TIMEOUT/)
  assert.equal(runtime.state.error, 'AGENT_RUN_TIMEOUT')
})

test('invalid concurrency configuration is rejected', () => {
  for (const limit of [0, -1, 1.5, 33]) assert.throws(() => fixture([], limit), /maxConcurrency/)
})

test('concurrency one serializes even eligible reads', async () => {
  const f = fixture([{ meta: read }, { meta: read }], 1)
  await f.runtime.run()
  assert.equal(f.stats.peak, 1)
})

test('write failure keeps earlier successes and skips later calls', async () => {
  const f = fixture([{ meta: read }, { meta: { executionType: 'WRITE' }, run: fail }, { meta: read }])
  await assert.rejects(f.runtime.run(), /TOOL_EXECUTION_FAILED/)
  assert.equal(f.results()[0].data, 0)
  assert.equal(f.results()[1].error.code, 'TOOL_EXECUTION_FAILED')
  assert.equal(f.results()[2].error.code, 'NOT_EXECUTED')
  assert.equal(f.history.length, 1)
})

test('a queued call cannot pick up a replacement tool', async () => {
  const f = fixture([{ meta: read, run: async () => {
    f.registry.unregister('t1')
    f.registry.register({ name: 't1', description: 'replacement', parameters: z.object({}),
      metadata: { executionType: 'WRITE' }, execute: async () => { f.trace.push('replacement'); return 1 } })
    return 0
  } }, { meta: read }], 1)
  await assert.rejects(f.runtime.run(), /AGENT_EXECUTION_FAILED/)
  assert.ok(!f.trace.includes('replacement'))
  assert.equal(f.results()[1].error.code, 'NOT_EXECUTED')
})

test('run timer is cleared after normal completion', async () => {
  const f = fixture([{ meta: read }], 2, 80)
  await f.runtime.run()
  await delay(100)
  assert.equal(f.signals[0].aborted, false)
  assert.equal(f.runtime.state.status, 'COMPLETED')
  assert.equal(f.parent.signal.aborted, false)
})
