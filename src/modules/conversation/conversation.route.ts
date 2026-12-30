import type { FastifyPluginAsync, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { Database } from '../../database/prisma.js'
import { userRepository } from '../user/user.repository.js'
import { userService } from '../user/user.service.js'

const size = 30
const page = z.object({ offset: z.coerce.number().int().min(0).max(1000000).default(0) })
const input = z.object({ message: z.string() })
const answer = z.object({
  content: z.string(),
  model: z.string().optional(),
  durationMs: z.number().optional(),
  usage: z.object({ totalTokens: z.number() }).nullish(),
})

export const conversationRoutes: FastifyPluginAsync<{ db: Database }> = async (app, { db }) => {
  const users = userService(userRepository(db))
  app.addHook('onRequest', async (_, reply) => { reply.header('Cache-Control', 'no-store') })

  async function authorize(request: FastifyRequest) {
    const token = /^Bearer ([a-f0-9]{64})$/i.exec(request.headers.authorization ?? '')?.[1]
    const identity = token && await users.authenticate(token)
    if (!identity) throw Object.assign(new Error('请先登录'), { statusCode: 401 })
    const query = page.safeParse(request.query)
    if (!query.success) throw Object.assign(new Error('分页参数无效'), { statusCode: 400 })
    return { userId: identity.userId, offset: query.data.offset }
  }

  app.get('/api/conversations', async request => {
    const { userId, offset } = await authorize(request)
    const rows = await db.conversation.findMany({
      where: { userId, status: 'ACTIVE' },
      select: { id: true, title: true, updatedAt: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      skip: offset, take: size + 1,
    })
    return { items: rows.slice(0, size), more: rows.length > size }
  })

  app.get('/api/conversations/:id/messages', async request => {
    const { userId, offset } = await authorize(request)
    const params = z.object({ id: z.uuid() }).safeParse(request.params)
    if (!params.success) throw Object.assign(new Error('会话 ID 无效'), { statusCode: 400 })

    // 按轮分页，避免把同一轮问答拆到两页。只返回展示字段，隐藏工具参数和运行快照。
    const conversation = await db.conversation.findFirst({
      where: { id: params.data.id, userId, status: 'ACTIVE' },
      select: { runs: {
        where: { userId },
        orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
        skip: offset, take: size + 1,
        select: { id: true, input: true, output: true, status: true, isAgent: true },
      } },
    })
    if (!conversation) throw Object.assign(new Error('会话不存在'), { statusCode: 404 })
    const items = conversation.runs.slice(0, size).reverse().map(run => {
      const result = answer.safeParse(run.output)
      const question = input.safeParse(run.input)
      return {
        id: run.id, status: run.status, isAgent: run.isAgent,
        message: question.data?.message ?? '',
        content: result.data?.content ?? '',
        model: result.data?.model, durationMs: result.data?.durationMs, usage: result.data?.usage,
      }
    })
    return { items, more: conversation.runs.length > size }
  })
}
