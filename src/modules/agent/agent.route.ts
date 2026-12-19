import { z } from 'zod'
import { ChatError } from '../chat/chat.types.js'
import type { FastifyRequest } from 'fastify'
import type { FastifyPluginAsync } from 'fastify'
import type { Database } from '../../database/prisma.js'
import { chatController } from '../chat/chat.controller.js'
import { agentRepository } from './agent.repository.js'
import { config } from '../../config/index.js'
import type { createModelClient } from '../llm/llm.client.js'
import { userRepository } from '../user/user.repository.js'
import { userService } from '../user/user.service.js'
import { agentService } from './agent.service.js'

type Options = { db: Database; provider: ReturnType<typeof createModelClient> }

export const agentRoutes: FastifyPluginAsync<Options> = async (app, { db, provider }) => {
  const repo = agentRepository(db, config.AGENT_RUN_TIMEOUT_MS)
  const service = agentService(repo, provider)
  const users = userService(userRepository(db))
  app.post('/api/agent/test', chatController(service.start, users)(false))

  async function owner(request: FastifyRequest) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization ?? '')?.[1]
    const identity = token && await users.authenticate(token)
    if (!identity) throw new ChatError('PERMISSION_DENIED')
    return identity.userId
  }

  const id = (request: FastifyRequest) => z.object({ runId: z.uuid() }).parse(request.params).runId
  app.setErrorHandler((error, request, reply) => {
    const failure = error instanceof ChatError ? error
      : error instanceof z.ZodError || (error instanceof Error && 'statusCode' in error && error.statusCode === 400)
        ? new ChatError('INVALID_ARGUMENTS') : new ChatError('DATABASE_ERROR')
    request.log.warn({ code: failure.code }, 'Agent request failed')
    return reply.code(failure.statusCode).send(failure.body)
  })
  app.get('/api/agent/runs', async request => {
    const userId = await owner(request)
    const query = z.object({ interrupted: z.enum(['true', 'false']).optional(),
      offset: z.coerce.number().int().min(0).max(1000000).default(0) }).parse(request.query)
    return repo.getRunHistory(userId, query.interrupted === 'true', query.offset)
  })
  app.get('/api/agent/runs/:runId', async request => {
    const run = await repo.getRun(await owner(request), id(request))
    if (!run) throw new ChatError('RUN_NOT_FOUND')
    return run
  })
  app.post('/api/agent/runs/:runId/resume', async (request, reply) => {
    const client = new AbortController()
    const stop = () => client.abort()
    reply.raw.once('close', stop)
    try {
      return await service.resume(await owner(request), id(request), client.signal)
    } finally {
      reply.raw.off('close', stop)
    }
  })
}
