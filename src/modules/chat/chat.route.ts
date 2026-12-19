import type { FastifyPluginAsync } from 'fastify'
import type { Database } from '../../database/prisma.js'
import { userRepository } from '../user/user.repository.js'
import { userService } from '../user/user.service.js'
import type { createModelClient } from '../llm/llm.client.js'
import { chatController } from './chat.controller.js'
import { chatRepository } from './chat.repository.js'
import { chatService } from './chat.service.js'
import { ChatError } from './chat.types.js'

export const chatRoutes: FastifyPluginAsync<{ db: Database; provider: ReturnType<typeof createModelClient> }> = async (app, { db, provider }) => {
  const handler = chatController(
    chatService(chatRepository(db), provider),
    userService(userRepository(db)),
  )
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500) {
      const failure = new ChatError('INVALID_ARGUMENTS')
      request.log.warn({ code: failure.code }, 'Invalid chat request')
      return reply.code(400).send(failure.body)
    }
    request.log.error('Unexpected chat request error')
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: '请求失败' })
  })
  app.post('/api/chat', handler(false))
  app.post('/api/chat/stream', handler(true))
}
