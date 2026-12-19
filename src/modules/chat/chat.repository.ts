import type { Database } from '../../database/prisma.js'
import { ChatError, type Answer, type ChatInput } from './chat.types.js'

type Run = { id: string; userId: string; conversationId: string }

export function chatRepository(db: Database) {
  return {
    begin(userId: string, input: ChatInput, model: string, lease?: { leaseId: string; leaseUntil: Date }) {
      return db.$transaction(async tx => {
        let conversationId = input.conversationId
        if (!conversationId) {
          const chat = await tx.conversation.create({
            data: { userId, title: Array.from(input.message).slice(0, 60).join('') },
          })
          conversationId = chat.id
        }
        // Serialize turn creation on this user's conversation, never across the model call.
        const owner = { id: conversationId, userId, status: 'ACTIVE' as const }
        const locked = await tx.conversation.updateMany({ where: owner, data: { updatedAt: new Date() } })
        if (!locked.count) throw new ChatError('CONVERSATION_NOT_FOUND')
        const scope = { userId, conversationId }
        const active = await tx.agentRun.findFirst({ where: { ...scope, status: { in: ['RUNNING', 'NEEDS_REVIEW'] } } })
        if (active) throw new ChatError('CONVERSATION_BUSY')

        const history = await tx.agentRun.findMany({
          where: { ...scope, status: 'SUCCEEDED' },
          select: { input: true, output: true },
          orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
          take: 10,
        })
        const run = await tx.agentRun.create({
          data: { ...scope, ...lease, isAgent: !!lease, input: { message: input.message, model } },
          select: { id: true, userId: true, conversationId: true },
        })
        await tx.message.create({ data: {
          conversationId, role: 'USER', content: input.message, metadata: { runId: run.id },
        } })
        return { history, run }
      })
    },

    finish(run: Run, answer: Answer) {
      const { content, ...metrics } = answer
      const { userId, conversationId } = run
      return db.$transaction(async tx => {
        await tx.conversation.update({
          where: { id: conversationId, userId }, data: { updatedAt: new Date() },
        })
        await tx.agentRun.update({
          where: { ...run, status: 'RUNNING' },
          data: { status: 'SUCCEEDED', output: answer, completedAt: new Date() },
        })
        await tx.message.create({ data: {
          conversationId, role: 'ASSISTANT', content, metadata: { runId: run.id, ...metrics },
        } })
      })
    },

    fail(run: Run, code: string, durationMs: number) {
      return db.agentRun.updateMany({
        where: { ...run, status: 'RUNNING' },
        data: {
          status: code === 'CLIENT_DISCONNECTED' ? 'CANCELLED' : 'FAILED',
          completedAt: new Date(), error: code, output: { durationMs },
        },
      })
    },
  }
}
