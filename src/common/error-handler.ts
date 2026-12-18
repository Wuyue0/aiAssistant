import type { FastifyInstance } from 'fastify'

// 错误得一些回调方法挂载到实例上
export function registerErrorHandlers(app: FastifyInstance) {
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ code: 'NOT_FOUND', message: 'Route not found' })
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof Error && 'statusCode' in error) {
      const status = error.statusCode
      if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500) {
        return reply.code(status).send({ code: 'REQUEST_ERROR', message: error.message })
      }
    }

    request.log.error({ err: error }, 'Unhandled request error')
    return reply.code(500).send({ code: 'INTERNAL_ERROR', message: 'Internal server error' })
  })
}
