import { conversationRoutes } from './modules/conversation/conversation.route.js'
import { agentRoutes } from './modules/agent/agent.route.js'
import { createModelClient } from './modules/llm/llm.client.js'
import { chatRoutes } from './modules/chat/chat.route.js'
import Fastify from 'fastify'
import { config } from './config/index.js'
import { registerErrorHandlers } from './common/error-handler.js'
import { createDatabase, databaseReady } from './database/prisma.js'
import { systemRoutes } from './modules/system/system.route.js'
import { userRoutes } from './modules/user/user.route.js'

export function buildApp() {
  const app = Fastify({ logger: { level: config.LOG_LEVEL } })
  const db = createDatabase()
  app.addHook('onClose', async () => db.$disconnect())
  registerErrorHandlers(app)
  app.register(systemRoutes, { checkDatabase: () => databaseReady(db) })
  app.register(userRoutes, { db })
  app.register(conversationRoutes, { db })
  const provider = createModelClient()
  app.register(chatRoutes, { db, provider })
  app.register(agentRoutes, { db, provider })
  return app
}
