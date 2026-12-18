import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { buildApp } from '../src/app.js'
import { createDatabase } from '../src/database/prisma.js'
import { config } from '../src/config/index.js'

test('PostgreSQL ownership and persistence', async t => {
  assert.notEqual(config.NODE_ENV, 'production')
  const app = buildApp()
  const db = createDatabase()
  const ids: string[] = []
  t.after(async () => {
    try {
      await db.$transaction([
        db.toolCall.deleteMany({ where: { agentRun: { userId: { in: ids } } } }),
        db.agentRun.deleteMany({ where: { userId: { in: ids } } }),
        db.message.deleteMany({ where: { conversation: { userId: { in: ids } } } }),
        db.conversation.deleteMany({ where: { userId: { in: ids } } }),
        db.user.deleteMany({ where: { id: { in: ids } } }),
      ])
    } finally {
      await Promise.all([db.$disconnect(), app.close()])
    }
  })

  const post = (payload: object) => app.inject({ method: 'POST', url: '/users', payload })
  async function register() {
    const username = randomUUID()
    const response = await post({ username, email: username + '@example.org' })
    assert.equal(response.statusCode, 201)
    const { user, token } = response.json()
    ids.push(user.id)
    assert.equal(user.accessTokenHash, undefined)
    return { user, token }
  }
  const a = await register()
  const b = await register()
  const url = '/users/' + a.user.id
  const read = (token: string) => app.inject({ url, headers: { authorization: 'Bearer ' + token } })
  assert.equal((await app.inject('/health/db')).statusCode, 200)
  assert.equal((await app.inject(url)).statusCode, 401)
  assert.equal((await read(b.token)).statusCode, 404)
  assert.deepEqual((await read(a.token)).json(), a.user)
  assert.equal((await post({ username: a.user.username, email: a.user.email })).statusCode, 409)
  assert.equal((await post({ username: '', email: 'invalid' })).statusCode, 400)

  const userId = a.user.id
  const chat = await db.conversation.create({ data: { userId, title: 'Fixture' } })
  const conversationId = chat.id
  const other = await db.conversation.findUnique({
    where: { userId_id: { id: conversationId, userId: b.user.id } },
  })
  assert.equal(other, null)
  await assert.rejects(db.agentRun.create({
    data: { userId: b.user.id, conversationId, input: {} },
  }), { code: 'P2003' })

  await db.message.create({ data: { conversationId, role: 'USER', content: 'test', metadata: { n: 1 } } })
  await db.agentRun.create({ data: {
    userId, conversationId, input: { text: 'fixture' },
    toolCalls: { create: { toolName: 'fixture', arguments: {}, result: { ok: true } } },
  } })
  const owner = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { conversations: { include: { messages: true, runs: { include: { toolCalls: true } } } } },
  })
  const [saved] = owner.conversations
  assert.equal(saved.id, conversationId)
  assert.deepEqual(saved.messages[0].metadata, { n: 1 })
  assert.deepEqual(saved.runs[0].toolCalls[0].result, { ok: true })
})
