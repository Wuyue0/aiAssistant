import type { FastifyReply, FastifyRequest } from 'fastify'
import { SystemService } from './system.service.js'

export function getHealth(_request: FastifyRequest, reply: FastifyReply) {
  return reply.send(SystemService.getHealth())
}
