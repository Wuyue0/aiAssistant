import type { FastifyPluginAsync } from 'fastify'
import type { Database } from '../../database/prisma.js'
import { userRepository } from './user.repository.js'
import { userService } from './user.service.js'
import { userController } from './user.controller.js'

export const userRoutes: FastifyPluginAsync<{ db: Database }> = async (app, { db }) => {
  const controller = userController(userService(userRepository(db)))
  // 创建用户
  app.post('/users', controller.create)
  // 获取用户信息
  app.get<{ Params: { id: string } }>('/users/:id', controller.get)
}
