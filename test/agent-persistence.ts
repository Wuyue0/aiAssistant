import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { Database } from '../src/database/prisma.js'
import { agentRepository } from '../src/modules/agent/agent.repository.js'
import { initialState } from '../src/modules/agent/runtime/agent-state.js'

export async function persistenceTests(t: TestContext, db: Database, base: string, ids: string[],
  token: string, other: string, requests: () => number) {
  const repo = agentRepository(db, 120000)
  const userId = ids[0]
  const api = (path: string, bearer = token) => fetch(base + '/api/agent/runs' + path, {
    method: path.endsWith('/resume') ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + bearer },
  })
  const expire = (id: string) => db.agentRun.update({ where: { id, userId }, data: { leaseUntil: new Date(0) } })
  const find = (message: string) => db.agentRun.findFirstOrThrow({
    where: { userId, isAgent: true, input: { path: ['message'], equals: message } },
    include: { snapshots: { orderBy: { version: 'asc' } }, toolCalls: true, modelCalls: { orderBy: { attempt: 'asc' } } },
  })
  const done = await find('tool-protocol')

  await t.test('terminal run, model attempts, tool ledger, snapshots and tokens agree', async () => {
    assert.equal(done.status, 'SUCCEEDED')
    assert.equal(done.leaseId, null)
    assert.equal(done.totalInputTokens, 22)
    assert.equal(done.totalOutputTokens, 8)
    assert.equal(done.totalToolCalls, 2)
    assert.deepEqual(done.modelCalls.map(m => m.status), ['SUCCEEDED', 'SUCCEEDED'])
    assert.ok(done.modelCalls.every(m => m.requestId?.startsWith('mock-') && m.duration !== null && m.completedAt))
    assert.deepEqual(done.toolCalls.map(m => m.toolCallId).sort(), ['id-0', 'id-1'])
    assert.ok(done.toolCalls.every(c => c.status === 'SUCCEEDED' && c.startedAt && c.completedAt && c.result))
    assert.deepEqual(done.snapshots.map(s => s.version), [1, 2, 3, 4])
    assert.equal((await repo.getLatestSnapshot(userId, done.id))?.version, 4)
    assert.equal((await api('/' + done.id + '/resume')).status, 409)
    assert.equal(await db.message.count({ where: { conversationId: done.conversationId, role: 'ASSISTANT',
      metadata: { path: ['runId'], equals: done.id } } }), 1)
  })

  await t.test('failed and cancelled runs close every model attempt', async () => {
    const failure = await find('fail')
    assert.equal(failure.status, 'FAILED')
    assert.deepEqual(failure.modelCalls.map(m => m.status), ['FAILED', 'FAILED', 'FAILED'])
    const cancelled = await find('agent-abort')
    assert.equal(cancelled.status, 'CANCELLED')
    assert.equal(cancelled.modelCalls[0].status, 'CANCELLED')
    assert.equal((cancelled.snapshots.at(-1)?.state as { status: string }).status, 'CANCELLED')
  })

  await t.test('history and details are scoped, omit internal state, arguments and credentials', async () => {
    const detail = await api('/' + done.id)
    assert.equal(detail.status, 200)
    const data = await detail.json()
    assert.equal(data.toolCalls.length, 2)
    assert.equal(data.modelCalls.length, 2)
    assert.doesNotMatch(JSON.stringify(data), /"arguments"|"result"|"state"|"input"|"output"|"leaseId"|"requestId"/)
    assert.equal((await api('/' + done.id, other)).status, 404)
    assert.equal((await api('/' + done.id + '/resume', other)).status, 404)
    assert.equal(await repo.getLatestSnapshot(ids[1], done.id), null)
    assert.deepEqual(await (await api('', other)).json(), [])
    assert.ok((await (await api('')).json()).some((item: { id: string }) => item.id === done.id))
    assert.equal((await api('', 'bad')).status, 403)
  })

  async function fixture() {
    const { run } = await repo.createRun(userId, { message: 'restart' }, 'local-test')
    const state = initialState({ runId: run.id, userId, conversationId: run.conversationId, signal: new AbortController().signal },
      [{ role: 'system', content: 'test' }, { role: 'user', content: 'restart' }])
    state.startedAt = new Date()
    state.status = 'RUNNING'
    const journal = repo.journal(run, '127.0.0.1', 'local-test')
    await journal.saveSnapshot(state)
    return { run, journal, state }
  }

  await t.test('optimistic version rejects stale snapshots and live leases cannot be stolen', async () => {
    const { run, state } = await fixture()
    const stale = repo.journal({ ...run, version: 0 }, 'mock', 'mock')
    await assert.rejects(stale.saveSnapshot(state), /DATABASE_ERROR/)
    assert.equal((await repo.getLatestSnapshot(userId, run.id))?.version, 1)
    assert.equal((await api('/' + run.id + '/resume')).status, 409)
  })

  await t.test('claim contention, stale worker fencing, exactly one resumed HTTP turn', async () => {
    const { run, state, journal } = await fixture()
    await expire(run.id)
    assert.ok((await (await api('?interrupted=true')).json()).some((r: { id: string }) => r.id === run.id))
    const before = requests()
    const path = '/' + run.id + '/resume'
    const responses = await Promise.all([api(path), api(path)])
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409])
    assert.equal(requests(), before + 1)
    await assert.rejects(journal.saveSnapshot(state), /DATABASE_ERROR/)
    assert.equal((await repo.getRun(userId, run.id))?.status, 'SUCCEEDED')
  })

  await t.test('lease replacement fences an old worker before the new worker finishes', async () => {
    const { run, state, journal } = await fixture()
    await expire(run.id)
    const next = await repo.claim(userId, run.id)
    assert.notEqual(next.run.leaseId, run.leaseId)
    await assert.rejects(journal.saveSnapshot(state), /DATABASE_ERROR/)
    await repo.journal(next.run, 'mock', 'local-test').saveSnapshot(state)
  })

  async function interruptedBatch() {
    const { run, state, journal } = await fixture()
    state.currentStep = state.modelCalls = 1
    await journal.startModel(state)
    state.usage = { promptTokens: 11, completionTokens: 4, totalTokens: 15 }
    state.budget = { tokens: state.usage, source: 'actual', costUsd: null }
    await journal.finishModel(state, { usage: state.usage })
    const calls = ['add_numbers', 'multiply_numbers'].map((name, i) => ({
      id: 'id-' + i, name, arguments: '{"a":3,"b":4}',
    }))
    state.messages.push({ role: 'assistant', content: null, calls })
    state.status = 'WAITING_TOOL'
    await journal.saveSnapshot(state)
    await journal.createToolCall(calls[0], 'READ')
    await journal.updateToolCall(calls[0], { toolName: calls[0].name, executionId: randomUUID(),
      success: true, duration: 3, data: 7, error: null })
    return { run, journal, calls, state }
  }

  await t.test('completed read is reused, interrupted read retried once, context and usage restored', async () => {
    const { run, journal, calls } = await interruptedBatch()
    await journal.createToolCall(calls[1], 'READ')
    await expire(run.id)
    const response = await api('/' + run.id + '/resume')
    assert.equal(response.status, 200)
    const answer = await response.json()
    assert.equal(answer.usage.totalTokens, 30)
    assert.equal(answer.currentStep, 2)
    const rows = await db.toolCall.findMany({ where: { agentRunId: run.id }, orderBy: { toolCallId: 'asc' } })
    assert.deepEqual(rows.map(r => r.attempts), [1, 2])
    assert.equal((await repo.getRun(userId, run.id))?.totalToolCalls, 2)
  })

  await t.test('ready checkpoint restores tool messages without re-running either tool', async () => {
    const { run, journal, calls, state } = await interruptedBatch()
    await journal.createToolCall(calls[1], 'READ')
    await journal.updateToolCall(calls[1], { toolName: calls[1].name, executionId: randomUUID(),
      success: true, duration: 3, data: 12, error: null })
    const rows = await db.toolCall.findMany({ where: { agentRunId: run.id }, orderBy: { toolCallId: 'asc' } })
    for (const row of rows) {
      const result = row.result as unknown as import('../src/modules/agent/tools/tool.types.js').ToolExecutionResult
      state.toolCalls.push({ callId: row.toolCallId, result })
      state.messages.push({ role: 'tool', callId: row.toolCallId, content: JSON.stringify({ success: true, data: result.data }) })
    }
    state.status = 'RUNNING'
    await journal.saveSnapshot(state)
    await expire(run.id)
    const response = await api('/' + run.id + '/resume')
    assert.equal(response.status, 200)
    assert.equal((await response.json()).usage.totalTokens, 30)
    assert.equal(await db.toolCall.count({ where: { agentRunId: run.id, attempts: 1 } }), 2)
  })

  await t.test('missing ledger row prevents replay even when snapshot is otherwise valid', async () => {
    const { run } = await interruptedBatch()
    await db.toolCall.deleteMany({ where: { agentRunId: run.id, status: 'SUCCEEDED' } })
    await expire(run.id)
    const before = requests()
    assert.equal((await (await api('/' + run.id + '/resume')).json()).code, 'NEEDS_REVIEW')
    assert.equal(requests(), before)
  })

  await t.test('uncertain write quarantined without another tool or model dispatch', async () => {
    const { run, journal, calls } = await interruptedBatch()
    await journal.createToolCall(calls[1], 'WRITE')
    await expire(run.id)
    const before = requests()
    const response = await api('/' + run.id + '/resume')
    assert.equal(response.status, 409)
    assert.equal((await response.json()).code, 'NEEDS_REVIEW')
    assert.equal(requests(), before)
    assert.equal((await repo.getRun(userId, run.id))?.status, 'NEEDS_REVIEW')
    const write = await db.toolCall.findFirstOrThrow({ where: { agentRunId: run.id, executionType: 'WRITE' } })
    assert.equal(write.status, 'NEEDS_REVIEW')
    assert.equal(write.attempts, 1)
  })

  await t.test('model started after snapshot cannot be silently replayed', async () => {
    const { run, state, journal } = await fixture()
    state.currentStep = state.modelCalls = 1
    await journal.startModel(state)
    await expire(run.id)
    const before = requests()
    assert.equal((await (await api('/' + run.id + '/resume')).json()).code, 'NEEDS_REVIEW')
    assert.equal(requests(), before)
  })
}
