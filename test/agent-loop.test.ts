import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { AgentRuntime } from '../src/modules/agent/runtime/agent-runtime.js'
import type { AgentMessage, AgentModel, Call, FinalAnswer } from '../src/modules/agent/runtime/agent-context.js'
import { basicTools } from '../src/modules/agent/tools/basic-tools.js'
import { ToolExecutor } from '../src/modules/agent/tools/tool-executor.js'
import type { ToolExecutor as Executor } from '../src/modules/agent/tools/tool.types.js'

const usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 }
const final = { content: '42', usage }
const call = (id: string, name = 'add_numbers', args = '{"a":20,"b":22}'): Call => ({ id, name, arguments: args })
const calls = (...items: Call[]) => ({ calls: items, content: null, usage })
const input = [{ role: 'user' as const, content: 'calculate' }]

function setup(model: AgentModel<FinalAnswer>, maxSteps = 4, executor?: Executor) {
  const registry = basicTools()
  const controller = new AbortController()
  const context = { runId: 'r', userId: 'u', conversationId: 'c', signal: controller.signal }
  const runtime = new AgentRuntime<FinalAnswer>(context, input, model, {
    registry, maxSteps, publicResult: (_, data) => z.number().parse(data),
    executor: executor ?? new ToolExecutor(registry, { logError: () => {} }),
  })
  return { runtime, controller, registry }
}

test('direct text is final; no tool runs', async () => {
  const { runtime } = setup(async (_, __, tools) => {
    assert.deepEqual(tools.map(t => t.name), ['add_numbers', 'multiply_numbers'])
    return final
  })
  assert.deepEqual(await runtime.run(), final)
  assert.equal(runtime.state.modelCalls, 1)
  assert.equal(runtime.state.toolCalls.length, 0)
  assert.equal(runtime.state.status, 'COMPLETED')
})

test('one tool followed by a final decision; assistant precedes matching result', async () => {
  const seen: AgentMessage[][] = []
  const { runtime } = setup(async history => {
    seen.push(history)
    return seen.length === 1 ? calls(call('one')) : final
  })
  await runtime.run()
  assert.deepEqual(seen[1], [...input, { role: 'assistant', calls: [call('one')], content: null },
    { role: 'tool', callId: 'one', content: '{"success":true,"data":42}' }])
  assert.equal(runtime.state.usage?.totalTokens, 10)
  assert.equal(runtime.state.toolCalls[0].result?.data, 42)
})

test('two different tools in one batch are answered in order', async () => {
  const { runtime } = setup(async history => history.length === 1
    ? calls(call('first'), call('second', 'multiply_numbers')) : final)
  await runtime.run()
  const state = runtime.state
  assert.equal(state.currentStep, 2)
  assert.equal(state.modelCalls, 2)
  assert.deepEqual(state.toolCalls.map(t => [t.callId, t.result?.data]), [['first', 42], ['second', 440]])
  assert.deepEqual(state.messages.map(m => m.role), ['user', 'assistant', 'tool', 'tool', 'assistant'])
  assert.deepEqual(state.messages.filter(m => m.role === 'tool').map(m => m.callId), ['first', 'second'])
})

test('follow-up calls can use earlier tool output', async () => {
  const { runtime } = setup(async history => {
    if (history.length === 1) return calls(call('sum'))
    if (history.length === 3) {
      const a = JSON.parse(history[2].content!).data
      return calls(call('product', 'multiply_numbers', JSON.stringify({ a, b: 2 })))
    }
    return { content: '84' }
  })
  assert.equal((await runtime.run()).content, '84')
  assert.equal(runtime.state.currentStep, 3)
  assert.equal(runtime.state.toolCalls[1].result?.data, 84)
  assert.equal(runtime.state.usage, null)
})

test('step limit prevents dispatch without a remaining decision', async () => {
  let count = 0
  const { runtime } = setup(async () => calls(call(String(++count))), 3)
  await assert.rejects(runtime.run(), /STEP_LIMIT_EXCEEDED/)
  assert.equal(runtime.state.currentStep, 3)
  assert.equal(runtime.state.modelCalls, 3)
  assert.equal(runtime.state.toolCalls.length, 2)
  assert.equal(runtime.state.status, 'FAILED')
  assert.equal(runtime.state.messages.at(-1)?.role, 'tool')
})

test('bad JSON, invalid parameters and unknown tools are recoverable', async () => {
  const { runtime } = setup(async history => {
    if (history.length === 1) return calls(call('a', 'absent'), call('b', 'add_numbers', '{'), call('c', 'add_numbers', '{}'))
    if (history.length === 5) {
      assert.deepEqual(history.slice(2).map(x => JSON.parse(x.content!).error.code),
        ['TOOL_NOT_FOUND', 'INVALID_ARGUMENTS', 'INVALID_ARGUMENTS'])
      return calls(call('fixed'))
    }
    return final
  })
  await runtime.run()
  assert.equal(runtime.state.status, 'COMPLETED')
  assert.equal(runtime.state.toolCalls.length, 4)
})

test('failed model does not retain internal error details', async () => {
  const { runtime } = setup(async () => { throw new Error('private') })
  await assert.rejects(runtime.run())
  assert.equal(runtime.state.error, 'MODEL_REQUEST_FAILED')
  assert.equal(runtime.state.status, 'FAILED')
  assert.doesNotMatch(JSON.stringify(runtime.state), /private/)
})

test('cancellation during a tool ends the run, aborts I/O and skips remaining calls', async () => {
  const { runtime, registry, controller } = setup(async () => calls(call('a', 'wait'), call('b')))
  registry.register({ name: 'wait', description: 'wait', parameters: z.object({}),
    execute: async (_, ctx) => {
      assert.equal(runtime.state.status, 'WAITING_TOOL')
      controller.abort()
      await delay(100, undefined, { signal: ctx.signal })
    },
  })
  await assert.rejects(runtime.run(), { name: 'AbortError' })
  assert.equal(runtime.state.status, 'CANCELLED')
  assert.equal(runtime.state.toolCalls.length, 1)
  assert.equal(runtime.state.toolCalls[0].result?.error?.code, 'TOOL_CANCELLED')
  assert.equal(runtime.state.messages.filter(m => m.role === 'tool').length, 2)
})

test('invalid batch is rejected before any execution', async () => {
  for (const decision of [calls(), calls(call('')), calls(call('id'), call('id')), calls(call('a', 'bad name'))]) {
    const { runtime } = setup(async () => decision)
    await assert.rejects(runtime.run(), /INVALID_TOOL_CALL/)
    assert.equal(runtime.state.toolCalls.length, 0)
  }
})

test('a reused call ID across rounds fails closed', async () => {
  const { runtime } = setup(async () => calls(call('dup')))
  await assert.rejects(runtime.run(), /INVALID_TOOL_CALL/)
  assert.equal(runtime.state.toolCalls.length, 1)
})

test('mismatched executor result cannot be paired', async () => {
  const { runtime } = setup(async () => calls(call('id')), 3, {
    execute: async () => ({ toolName: 'wrong', executionId: 'x', success: true, duration: 1, data: 0, error: null }),
  })
  await assert.rejects(runtime.run(), /INVALID_TOOL_CALL/)
  assert.equal(runtime.state.modelCalls, 1)
})

for (const code of ['TOOL_EXECUTION_FAILED', 'TOOL_TIMEOUT', 'PERMISSION_DENIED']) {
  test(code + ' is terminal and no subsequent tools run', async () => {
    const { runtime, registry } = setup(async () => calls(call('a', 'danger'), call('b')))
    registry.register({ name: 'danger', description: 'fixture', parameters: z.object({}),
      metadata: { timeoutMs: 20, permissions: code === 'PERMISSION_DENIED' ? ['private'] : [] },
      execute: async (_, ctx) => {
        if (code === 'TOOL_TIMEOUT') await delay(200, undefined, { signal: ctx.signal })
        throw new Error('secret')
      },
    })
    await assert.rejects(runtime.run(), { code })
    assert.equal(runtime.state.error, code)
    assert.equal(runtime.state.modelCalls, 1)
    assert.equal(runtime.state.toolCalls.length, 1)
    assert.doesNotMatch(JSON.stringify(runtime.state), /secret/)
  })
}

test('unexpected private output is withheld and counted, never mistaken for an unexecuted tool', async () => {
  const { runtime, registry } = setup(async () => calls(call('one', 'private'), call('two')))
  registry.register({
    name: 'private', description: 'fixture', parameters: z.object({}),
    execute: async () => ({ token: 'do-not-forward' }),
  })
  await assert.rejects(runtime.run(), /AGENT_EXECUTION_FAILED/)
  assert.equal(runtime.state.toolCalls.length, 1)
  assert.equal(runtime.state.modelCalls, 1)
  assert.doesNotMatch(JSON.stringify(runtime.state), /do-not-forward/)
  assert.match(runtime.state.messages.at(-1)!.content!, /NOT_EXECUTED/)
})
