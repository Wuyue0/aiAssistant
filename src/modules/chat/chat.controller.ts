import { once } from 'node:events'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { userService } from '../user/user.service.js'
import type { chatService } from './chat.service.js'
import { chatSchema } from './chat.schema.js'
import { ChatError } from './chat.types.js'

export function chatController(chat: ReturnType<typeof chatService>, users: ReturnType<typeof userService>) {
  return (stream: boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
    const raw = reply.raw //Node.js 原生的 HTTP ServerResponse 对象
    // 信号控制器
    const client = new AbortController()
    const cancel = () => client.abort()
    raw.once('close', cancel) // 相应控制绑定cancel事件
    const send = async (event: string, data: unknown, signal = client.signal) => {
      client.signal.throwIfAborted()
      if (!raw.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')) {
        await once(raw, 'drain', { signal })
      }
    }
    try {
      const parsed = chatSchema.safeParse(request.body)
      if (!parsed.success) throw new ChatError('INVALID_ARGUMENTS')
      const token = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization ?? '')?.[1]
      const identity = token && await users.authenticate(token)
      if (!identity) throw new ChatError('PERMISSION_DENIED')
      if (raw.destroyed) return
      const result = await chat(identity, parsed.data, client.signal, stream ? {
        start: async conversationId => {
          client.signal.throwIfAborted()
          reply.hijack()
          raw.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
          })
          await send('start', { conversationId })
        },
        delta: (content, signal) => send('delta', { content }, signal),
      } : undefined)
      if (!stream) return reply.send(result)
      const { content: _content, ...summary } = result
      await send('done', summary)
    } catch (error) {
      const failure = error instanceof ChatError ? error : new ChatError('DATABASE_ERROR')
      request.log.error({ code: failure.code }, 'Chat request failed')
      if (raw.destroyed) return
      if (!raw.headersSent) return reply.code(failure.statusCode).send(failure.body)
      await send('error', failure.body).catch(() => cancel())
    } finally {
      raw.off('close', cancel) // 请求处理结束后还会移除监听器
      if (stream && raw.headersSent && !raw.writableEnded && !raw.destroyed) raw.end()
    }
  }
}
