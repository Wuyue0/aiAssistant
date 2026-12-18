import type { FastifyReply, FastifyRequest } from 'fastify'
import type { userService } from './user.service.js'

export function userController(service: ReturnType<typeof userService>) {
  return {
    async create(request: FastifyRequest, reply: FastifyReply) {
      const result = await service.create(request.body)
      return reply.header('Cache-Control', 'no-store').code(201).send(result)
    },
    async get(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
      const token = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization ?? '')?.[1]
      const user = await service.get(request.params.id, token)
      return reply.header('Cache-Control', 'no-store').send(user)
    },
  }
}
