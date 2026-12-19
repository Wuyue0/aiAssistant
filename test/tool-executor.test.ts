import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { AgentContext } from '../src/modules/agent/runtime/agent-context.js'
import { ToolRegistry } from '../src/modules/agent/tools/tool-registry.js'
import { ToolExecutor } from '../src/modules/agent/tools/tool-executor.js'
import type { ToolErrorCode, ToolExecutionResult, ToolMetadata } from '../src/modules/agent/tools/tool.types.js'

function context(signal = new AbortController().signal): AgentContext {
  return { runId: 'r', userId: 'owner', conversationId: 'c', permissions: ['test:read'], signal }
}

function setup(
  action: (n: number, ctx: AgentContext) => Promise<unknown>,
  metadata: ToolMetadata = {},
  options: ConstructorParameters<typeof ToolExecutor>[1] = {},
) {
  const registry = new ToolRegistry()
  const logs: unknown[] = []
  let calls = 0
  registry.register({
    name: 'test', description: 'Test fixture', metadata,
    parameters: z.object({ n: z.string().regex(/^\d+$/).transform(Number) }),
    execute: async ({ n }, ctx) => { calls++; return action(n, ctx) },
  })
  const executor = new ToolExecutor(registry, { logError: event => logs.push(event), ...options })
  return { executor, logs, calls: () => calls }
}

function failure(result: ToolExecutionResult, code: ToolErrorCode) {
  assert.equal(result.success, false)
  assert.equal(result.data, null)
  assert.equal(result.error.code, code)
  assert.ok(result.duration >= 0)
  assert.ok(result.executionId)
}

const input = { n: '42' }

test('JSON arguments are transformed; identity comes from the server', async () => {
  const { executor } = setup(async (n, ctx) => [n, ctx.userId, ctx.runId], { permissions: ['test:read'] })
  const result = await executor.execute('test', '{"n":"42","userId":"other"}', context())
  assert.equal(result.success, true)
  assert.equal(result.toolName, 'test')
  assert.equal(result.error, null)
  assert.deepEqual(result.data, [42, 'owner', 'r'])
})

test('missing tool never executes', async () => {
  const { executor, calls } = setup(async () => 1)
  const result = await executor.execute('absent', input, context())
  failure(result, 'TOOL_NOT_FOUND')
  assert.equal(calls(), 0)
})

test('bad JSON and schema failures stop before permission checks', async () => {
  let checks = 0
  const { executor, calls } = setup(async () => 1, {}, { checkPermission: () => { checks++; return true } })
  for (const raw of ['{', null, {}, { n: '-1' }]) {
    const result = await executor.execute('test', raw, context())
    failure(result, 'INVALID_ARGUMENTS')
    assert.equal(result.error?.recoverable, true)
  }
  assert.equal(checks, 0)
  assert.equal(calls(), 0)
})

test('all grants are required; forged arguments and permissive policy cannot add grants', async () => {
  const { executor, calls } = setup(async () => 1, { permissions: ['test:read', 'test:write'] },
    { checkPermission: () => true })
  const result = await executor.execute('test', { ...input, permissions: ['test:write'] }, context())
  failure(result, 'PERMISSION_DENIED')
  assert.equal(result.error?.recoverable, false)
  assert.equal(calls(), 0)
})

test('extra policy can veto an authorized call', async () => {
  const { executor, calls } = setup(async () => 1, {}, { checkPermission: async () => false })
  failure(await executor.execute('test', input, context()), 'PERMISSION_DENIED')
  assert.equal(calls(), 0)
})

test('tool-specific timeout aborts cooperative I/O and prevents a late write', async () => {
  let wrote = false
  let aborted = false
  const { executor } = setup(async (_, ctx) => {
    try {
      await delay(60, null, { signal: ctx.signal })
      wrote = true
    } finally { aborted = ctx.signal.aborted }
  }, { timeoutMs: 15 }, { defaultTimeoutMs: 500 })
  const parent = context()
  failure(await executor.execute('test', input, parent), 'TOOL_TIMEOUT')
  await delay(75)
  assert.ok(aborted)
  assert.equal(wrote, false)
  assert.equal(parent.signal.aborted, false)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

test('default timeout bounds waiting but cannot stop an uncooperative tool', async () => {
  let finished = false
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { executor } = setup(async () => { await gate; finished = true }, {}, { defaultTimeoutMs: 20 })
  const result = await executor.execute('test', input, context())
  failure(result, 'TOOL_TIMEOUT')
  assert.equal(finished, false)
  release()
  await gate
  assert.equal(finished, true)
  assert.equal(result.success, false)
})

test('timeout during authorization never starts tool afterwards', async () => {
  const { executor, calls } = setup(async () => 1, {}, {
    defaultTimeoutMs: 15, checkPermission: async () => { await delay(50); return true },
  })
  failure(await executor.execute('test', input, context()), 'TOOL_TIMEOUT')
  await delay(65)
  assert.equal(calls(), 0)
})

test('exception details and arguments are absent from results and logs', async () => {
  const { executor, logs } = setup(async () => { throw new Error('secret-stack') })
  const result = await executor.execute('test', { ...input, key: 'secret-input' }, context())
  failure(result, 'TOOL_EXECUTION_FAILED')
  assert.deepEqual(logs, [{ code: 'TOOL_EXECUTION_FAILED', executionId: result.executionId, duration: result.duration }])
  assert.doesNotMatch(JSON.stringify([result, logs]), /secret|stack/)
})

test('empty success becomes null; zero and false remain data', async () => {
  for (const value of [undefined, null, 0, false, '']) {
    const { executor } = setup(async () => value)
    const result = await executor.execute('test', input, context())
    assert.ok(result.success)
    assert.equal(result.data, value ?? null)
  }
})

test('duration uses elapsed milliseconds and successful calls release listeners and timer', async () => {
  let child: AbortSignal | undefined
  const { executor } = setup(async (_, ctx) => { child = ctx.signal; await delay(25) }, { timeoutMs: 100 })
  const parent = context()
  const result = await executor.execute('test', input, parent)
  assert.ok(result.success && result.duration >= 15)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
  assert.equal(getEventListeners(child!, 'abort').length, 0)
  await delay(110)
  assert.equal(child!.aborted, false)
})

test('pre-cancelled execution cannot start', async () => {
  const { executor, calls } = setup(async () => 1)
  failure(await executor.execute('test', input, context(AbortSignal.abort())), 'TOOL_CANCELLED')
  assert.equal(calls(), 0)
})

test('concurrent calls have independent signals and IDs', async () => {
  const controller = new AbortController()
  const { executor } = setup(async (n, ctx) => {
    if (n === 1) controller.abort()
    await delay(5, null, { signal: ctx.signal })
    return n
  })
  const [a, b] = await Promise.all([
    executor.execute('test', { n: '1' }, context(controller.signal)),
    executor.execute('test', input, context()),
  ])
  failure(a, 'TOOL_CANCELLED')
  assert.equal(b.data, 42)
  assert.notEqual(a.executionId, b.executionId)
})

test('invalid timeouts are rejected before execution', () => {
  assert.throws(() => setup(async () => 1, { timeoutMs: -1 }))
  assert.throws(() => setup(async () => 1, {}, { defaultTimeoutMs: 0 }))
})
