import assert from 'node:assert/strict'
import test from 'node:test'
import { buildApp } from '../src/app.js'

test('HTTP responses', async (t) => {
  const app = buildApp()
  t.after(() => app.close())
  app.get('/fail', async () => { throw new Error('private detail') })
  app.get('/invalid', async () => {
    throw Object.assign(new Error('Invalid input'), { statusCode: 400 })
  })

  await t.test('/health', async () => {
    const start = Date.now()
    const response = await app.inject({ method: 'GET', url: '/health' })
    assert.equal(response.statusCode, 200)
    assert.match(response.headers['content-type'] ?? '', /^application\/json/)
    const body = response.json()
    assert.equal(body.status, 'ok')
    assert.equal(body.service, 'enterprise-ai-assistant')
    const time = Date.parse(body.timestamp)
    assert.ok(time >= start && time <= Date.now())
    assert.equal(body.timestamp, new Date(time).toISOString())
  })

  for (const [url, status, body] of [
    ['/missing', 404, { code: 'NOT_FOUND', message: 'Route not found' }],
    ['/invalid', 400, { code: 'REQUEST_ERROR', message: 'Invalid input' }],
    ['/fail', 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' }],
  ] as const) {
    await t.test(url, async () => {
      const response = await app.inject({ method: 'GET', url })
      assert.equal(response.statusCode, status)
      assert.deepEqual(response.json(), body)
    })
  }
})
