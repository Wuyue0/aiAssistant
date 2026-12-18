import type { FastifyPluginAsync } from 'fastify'
import { getHealth } from './system.controller.js'

export const systemRoutes: FastifyPluginAsync<{ checkDatabase: () => Promise<boolean> }> =
  async (app, { checkDatabase }) => {
    app.get('/health', getHealth)
    app.get('/health/db', async (_request, reply) => {
      const ready = await checkDatabase()
      return reply.code(ready ? 200 : 503).send({ status: ready ? 'ok' : 'unavailable' })
    })
  }
