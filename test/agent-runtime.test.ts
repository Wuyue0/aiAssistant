import test from 'node:test'
import assert from 'node:assert/strict'
import { AgentRuntime } from '../src/modules/agent/runtime/agent-runtime.js'

const context = { runId: 'r1', userId: 'u1', conversationId: 'c1', signal: new AbortController().signal }
const messages = [{ role: 'user' as const, content: 'hello' }]

test('IDLE snapshot is isolated from caller changes', () => {
  const runtime = new AgentRuntime(context, messages, async () => ({ content: 'hi' }))
  const snapshot = runtime.state
  assert.deepEqual(snapshot, {
    runId: 'r1', userId: 'u1', conversationId: 'c1',
    status: 'IDLE', currentStep: 0, modelCalls: 0, toolCalls: [], usage: null, messages, startedAt: null, completedAt: null, error: null,
  })
  snapshot.messages[0].content = 'changed'
  assert.equal(runtime.state.messages[0].content, 'hello')
})

test('RUNNING -> COMPLETED, one step and no duplicate execution', async () => {
  let resolve!: (answer: { content: string }) => void
  const step = new Promise<{ content: string }>(done => { resolve = done })
  const runtime = new AgentRuntime(context, messages, async (prompt, signal) => {
    assert.equal(signal.aborted, false)
    assert.notEqual(signal, context.signal)
    assert.deepEqual(prompt, messages)
    return step
  })
  const pending = runtime.run()
  const running = runtime.state
  assert.equal(running.status, 'RUNNING')
  assert.equal(running.currentStep, 1)
  assert.ok(running.startedAt)
  assert.equal(running.completedAt, null)
  await assert.rejects(runtime.run(), /already started/)
  resolve({ content: 'hi' })
  assert.equal((await pending).content, 'hi')
  assert.equal(running.status, 'RUNNING')
  assert.equal(runtime.state.status, 'COMPLETED')
  assert.ok(runtime.state.completedAt)
  assert.deepEqual(runtime.state.messages, [...messages, { role: 'assistant', content: 'hi' }])
  await assert.rejects(runtime.run(), /already started/)
})

test('model failure is rethrown without retaining provider details', async () => {
  const runtime = new AgentRuntime(context, messages, async () => { throw new Error('private detail') })
  await assert.rejects(runtime.run(), /LLM_REQUEST_FAILED/)
  assert.equal(runtime.state.status, 'FAILED')
  assert.equal(runtime.state.error, 'LLM_REQUEST_FAILED')
  assert.deepEqual(runtime.state.messages, messages)
  assert.ok(runtime.state.completedAt)
})

test('abort discards a late model result', async () => {
  const controller = new AbortController()
  const runtime = new AgentRuntime({ ...context, signal: controller.signal }, messages, async () => {
    controller.abort()
    return { content: 'late' }
  })
  await assert.rejects(runtime.run(), { name: 'AbortError' })
  assert.equal(runtime.state.status, 'CANCELLED')
  assert.ok(runtime.state.completedAt)
  assert.deepEqual(runtime.state.messages, messages)
})
