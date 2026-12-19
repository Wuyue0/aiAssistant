import type { FastifyPluginAsync } from 'fastify'
import type { Database } from '../../database/prisma.js'
import { chatController } from '../chat/chat.controller.js'
import { chatRepository } from '../chat/chat.repository.js'
import type { createModelClient } from '../llm/llm.client.js'
import { userRepository } from '../user/user.repository.js'
import { userService } from '../user/user.service.js'
import { agentService } from './agent.service.js'

type Options = { db: Database; provider: ReturnType<typeof createModelClient> }

export const agentRoutes: FastifyPluginAsync<Options> = async (app, { db, provider }) => {
  const run = agentService(chatRepository(db), provider)
  const users = userService(userRepository(db))
  app.post('/api/agent/test', chatController(run, users)(false))
}
