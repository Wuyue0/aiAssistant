import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

test('chat over HTTP with PostgreSQL and a local OpenAI-compatible endpoint', async t => {
  assert.notEqual(process.env.NODE_ENV, 'production')
  const prompts: {role: string; content: string}[][] = []
  const closed = new Set<string>()
  const key = randomUUID()
  const mock = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions' || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(401).end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { messages, stream, tools } = JSON.parse(raw)
    prompts.push(messages)
    const text = messages.at(-1).content
    const usage = { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 }
    const model = 'local-test'
    res.setHeader('x-request-id', 'mock-' + prompts.length)
    res.on('close', () => closed.add(text))
    if (text === 'agent-abort') return
    if (text === 'auth-error') return res.writeHead(401).end()
    if (text === 'quota') return res.writeHead(429, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { code: 'insufficient_quota' } }))
    if (prompts.filter(row => row.at(-1)?.content === text).length === 1) {
      if (text === 'rate-limit') return res.writeHead(429, { 'Retry-After': '0' }).end()
      if (text === 'network-reset') return res.destroy()
    }
    if (text === 'tool-protocol') {
      const names = tools?.map((tool: { function: { name: string } }) => tool.function.name)
      if (names?.join(',') !== 'add_numbers,multiply_numbers') return res.writeHead(400).end()
      const tool_calls = names.map((name: string, i: number) => ({
        type: 'function', id: 'id-' + i, function: { name, arguments: '{"a":3,"b":4}' },
      }))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ model, usage, choices: [{
        message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls',
      }] }))
      return
    }
    if (messages.at(-1).role === 'tool') {
      const [assistant, first, second] = messages.slice(-3)
      const valid = assistant.role === 'assistant' && assistant.content === null
        && assistant.tool_calls?.length === 2
        && assistant.tool_calls.every((c: {id: string; type: string; function: {arguments: string}}, i: number) =>
          c.id === 'id-' + i && c.type === 'function' && c.function.arguments === '{"a":3,"b":4}')
        && first.role === 'tool' && first.tool_call_id === 'id-0' && JSON.parse(first.content).data === 7
        && second.tool_call_id === 'id-1' && JSON.parse(second.content).data === 12
      if (!valid) return res.writeHead(400).end()
    }
    if (text === 'invalid-tool') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ model, usage, choices: [{ finish_reason: 'tool_calls',
        message: { role: 'assistant', content: null, tool_calls: [{ type: 'function', function: { name: 'bad' } }] },
      }] }))
      return
    }
    if (text === 'timeout') return
    if (text === 'fail') {
      res.writeHead(500).end(JSON.stringify({ error: { message: key } }))
      return
    }
    if (!stream) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ model, usage, choices: [{ message: { content: '你好' }, finish_reason: 'stop' }] }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const emit = (data: object) => res.write('data: ' + JSON.stringify({ model, ...data }) + '\n\n')
    emit({ choices: [{ delta: { content: '你' } }] })
    if (text === 'cancel' || text === 'stall') return
    await delay(30)
    if (text === 'broken') {
      res.end('data: [DONE]\n\n')
      return
    }
    emit({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })
    if (text !== 'missing-usage') emit({ choices: [], usage })
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(resolve => mock.listen(0, '127.0.0.1', resolve))
  t.after(() => { mock.closeAllConnections(); mock.close() })
  const address = mock.address()
  assert.ok(address && typeof address !== 'string')
  Object.assign(process.env, {
    OPENAI_API_KEY: key, OPENAI_BASE_URL: 'http://127.0.0.1:' + address.port + '/v1',
    AGENT_RETRY_BASE_MS: '5', AGENT_MAX_RETRIES: '2',
    OPENAI_STREAM_USAGE: 'true', OPENAI_MODEL: 'local-test', MODEL_TIMEOUT_MS: '1500', LOG_LEVEL: 'silent',
  })
  const { config } = await import('../src/config/index.js')
  assert.notEqual(config.NODE_ENV, 'production')
  const { buildApp } = await import('../src/app.js')
  const { createDatabase } = await import('../src/database/prisma.js')
  const db = createDatabase()
  const app = buildApp()
  const base = await app.listen({ port: 0, host: '127.0.0.1' })
  const ids: string[] = []
  t.after(async () => {
    try {
      await db.$transaction([
        db.message.deleteMany({ where: { conversation: { userId: { in: ids } } } }),
        db.agentRun.deleteMany({ where: { userId: { in: ids } } }),
        db.conversation.deleteMany({ where: { userId: { in: ids } } }),
        db.user.deleteMany({ where: { id: { in: ids } } }),
      ])
    } finally {
      await db.$disconnect()
      app.server.closeAllConnections()
      await app.close()
    }
  })
  async function register() {
    const username = randomUUID()
    const res = await app.inject({ method: 'POST', url: '/users', payload: { username, email: username + '@example.org' } })
    assert.equal(res.statusCode, 201)
    const { user, token } = res.json()
    ids.push(user.id)
    return token
  }
  const a = await register()
  const b = await register()
  const post = (body: object, stream = false, token = a, signal?: AbortSignal) => fetch(
    base + '/api/chat' + (stream ? '/stream' : ''), {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body), signal,
    })
  const first = await post({ message: 'first' })
  assert.equal(first.status, 200)
  const result = await first.json()
  const { conversationId } = result
  const scope = { userId: ids[0], conversationId }
  const send = (message: string, stream = false) => post({ message, conversationId }, stream)

  await t.test('normal completion', () => {
    assert.equal(result.content, '你好')
    assert.equal(result.usage.totalTokens, 15)
    assert.equal(prompts[0][0].role, 'system')
    assert.equal(prompts[0].length, 2)
  })
  await t.test('SSE, multi-turn context, stored messages and usage', async () => {
    const res = await send('second', true)
    assert.match(res.headers.get('content-type')!, /text\/event-stream/)
    const data = await res.text()
    assert.deepEqual(data.match(/event: \w+/g), ['event: start', 'event: delta', 'event: delta', 'event: done'])
    assert.match(data, /"totalTokens":15/)
    assert.deepEqual(prompts.at(-1)!.slice(1).map(m => m.content), ['first', '你好', 'second'])
    const messages = await db.message.findMany({ where: { conversationId, conversation: { userId: ids[0] } } })
    assert.equal(messages.length, 4)
    assert.equal(messages.filter(m => m.role === 'ASSISTANT' && m.content === '你好').length, 2)
    const runs = await db.agentRun.findMany({ where: { ...scope, status: 'SUCCEEDED' } })
    assert.equal(runs.length, 2)
    for (const run of runs) {
      const out = run.output as { model: string; usage: { totalTokens: number }; durationMs: number }
      assert.equal(out.model, 'local-test')
      assert.equal(out.usage.totalTokens, 15)
      assert.ok(out.durationMs >= 0 && run.completedAt)
    }
  })
  await t.test('isolation and validation before streaming', async () => {
    assert.equal((await post({ conversationId, message: 'x' }, true, b)).status, 404)
    assert.equal((await post({ message: 'x' }, false, 'invalid')).status, 403)
    assert.equal((await post({ message: 'x', userId: ids[1] })).status, 400)
    assert.equal((await send(' ')).status, 400)
    assert.equal(prompts.length, 2)
  })
  await t.test('provider failure, incomplete stream and timeouts', async () => {
    const failure = await send('fail')
    assert.equal(failure.status, 502)
    const body = await failure.text()
    assert.match(body, /MODEL_REQUEST_FAILED/)
    assert.ok(!body.includes(key))
    const partial = await (await send('broken', true)).text()
    assert.match(partial, /event: error/)
    assert.doesNotMatch(partial, /event: done/)
    assert.equal((await send('timeout')).status, 504)
    const timeout = await (await send('stall', true)).text()
    assert.match(timeout, /MODEL_TIMEOUT/)
  })
  await t.test('abort cancels upstream and excludes partial messages', async () => {
    const controller = new AbortController()
    const res = await post({ message: 'cancel', conversationId }, true, a, controller.signal)
    const reader = res.body!.getReader()
    let data = ''
    while (!data.includes('event: delta')) {
      const part = await reader.read()
      assert.equal(part.done, false)
      data += new TextDecoder().decode(part.value)
    }
    assert.equal((await send('busy')).status, 409)
    controller.abort()
    for (let i = 0; i < 40; i++) {
      if (closed.has('cancel') && await db.agentRun.count({ where: { ...scope, status: 'CANCELLED' } })) break
      await delay(25)
    }
    assert.ok(closed.has('cancel'))
    assert.equal(await db.agentRun.count({ where: { ...scope, error: 'CLIENT_DISCONNECTED' } }), 1)
    assert.equal(await db.agentRun.count({ where: { ...scope, status: 'FAILED' } }), 4)
    assert.equal(await db.message.count({ where: { conversationId, role: 'ASSISTANT' } }), 2)
  })

  await t.test('database failure after successful generation', async () => {
    const { chatRepository } = await import('../src/modules/chat/chat.repository.js')
    const { chatService } = await import('../src/modules/chat/chat.service.js')
    const { createModelClient } = await import('../src/modules/llm/llm.client.js')
    const repo = chatRepository(db)
    const chat = chatService({
      ...repo,
      async finish() { throw new Error('simulated write failure') },
    }, createModelClient())
    await assert.rejects(
      chat({ userId: ids[0] }, { conversationId, message: 'save' }, new AbortController().signal),
      { code: 'DATABASE_ERROR' },
    )
    assert.equal(await db.agentRun.count({ where: { ...scope, error: 'DATABASE_ERROR', status: 'FAILED' } }), 1)
    assert.equal(await db.message.count({ where: { conversationId, role: 'ASSISTANT' } }), 2)
    assert.deepEqual(prompts.at(-1)!.slice(1).map(m => m.content), ['first', '你好', 'second', '你好', 'save'])
  })

  await t.test('agent route enforces ownership, SDK tool protocol, usage and persistence', async () => {
    const run = (token: string, message: string) => fetch(base + '/api/agent/test', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId, message }),
    })
    assert.equal((await run(b, 'forbidden')).status, 404)
    const before = prompts.length
    const response = await run(a, 'agent')
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(prompts.length, before + 1)
    assert.equal(result.status, 'COMPLETED')
    assert.equal(result.currentStep, 1)
    assert.equal(result.content, '你好')
    assert.equal(result.conversationId, conversationId)
    const saved = await db.agentRun.findUniqueOrThrow({ where: { id: result.runId, ...scope } })
    assert.equal(saved.status, 'SUCCEEDED')
    assert.ok(saved.completedAt)
    const multi = await run(a, 'tool-protocol')
    assert.equal(multi.status, 200)
    const report = await multi.json()
    assert.equal(report.currentStep, 2)
    assert.equal(report.modelCalls, 2)
    assert.equal(report.toolCallCount, 2)
    assert.equal(report.usage.totalTokens, 30)
    assert.equal(report.toolCalls, undefined)
    const stored = await db.agentRun.findUniqueOrThrow({ where: { id: report.runId, ...scope } })
    assert.equal(stored.status, 'SUCCEEDED')
    assert.equal((stored.output as { toolCallCount: number }).toolCallCount, 2)
    const invalid = await run(a, 'invalid-tool')
    assert.equal(invalid.status, 502)
    assert.equal((await invalid.json()).code, 'INVALID_TOOL_CALL')
    assert.equal((await run(a, 'fail')).status, 502)
    assert.equal(await db.agentRun.count({
      where: { ...scope, status: 'FAILED', input: { path: ['message'], equals: 'fail' } },
    }), 2)
  })
  await t.test('stream without final usage keeps estimate separate', async () => {
    const response = await post({ message: 'missing-usage' }, true)
    const text = await response.text()
    assert.match(text, /"usage":null/)
    assert.match(text, /"estimatedUsage":\{/)
  })

  const agent = (message: string, signal?: AbortSignal) => fetch(base + '/api/agent/test', {
    method: 'POST', headers: { authorization: 'Bearer ' + a, 'content-type': 'application/json' },
    body: JSON.stringify({ message, conversationId }), signal,
  })
  for (const message of ['network-reset', 'rate-limit', 'auth-error', 'quota']) {
    await t.test('SDK retry classification ' + message, async () => {
      const before = prompts.length
      const response = await agent(message)
      const retry = message === 'network-reset' || message === 'rate-limit'
      assert.equal(response.status, retry ? 200 : 502)
      assert.equal(prompts.length - before, retry ? 2 : 1)
      const body = await response.json()
      if (retry) assert.equal(body.modelCalls, 2)
      else assert.equal(body.code, 'LLM_REQUEST_FAILED')
    })
  }

  await t.test('agent HTTP disconnect cancels upstream and database run', async () => {
    const controller = new AbortController()
    const pending = agent('agent-abort', controller.signal)
    for (let i = 0; i < 100 && prompts.at(-1)?.at(-1)?.content !== 'agent-abort'; i++) await delay(10)
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    const where = { ...scope, status: 'CANCELLED' as const, input: { path: ['message'], equals: 'agent-abort' } }
    for (let i = 0; i < 100; i++) {
      if (closed.has('agent-abort') && await db.agentRun.count({ where })) break
      await delay(10)
    }
    assert.ok(closed.has('agent-abort'))
    assert.equal(await db.agentRun.count({ where }), 1)
  })
  const { persistenceTests } = await import('./agent-persistence.js')
  await t.test('Agent persistence', child => persistenceTests(child, db, base, ids, a, b, () => prompts.length))
})
