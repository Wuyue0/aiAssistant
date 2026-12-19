import { randomUUID } from 'node:crypto'
import type { Database } from '../../database/prisma.js'
import type { Prisma } from '../../generated/prisma/client.js'
import { chatRepository } from '../chat/chat.repository.js'
import { ChatError, type ChatInput, type Answer } from '../chat/chat.types.js'
import { AgentError, type AgentState } from './runtime/agent-state.js'
import type { Journal } from './runtime/journal.js'

type Tx = Prisma.TransactionClient
export type Lease = { id: string; userId: string; conversationId: string; leaseId: string; version: number }
const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value))
const summary = {
  id: true, conversationId: true, status: true, currentStep: true, startedAt: true, completedAt: true,
  totalInputTokens: true, totalOutputTokens: true, totalToolCalls: true, usageSource: true,
  leaseUntil: true, error: true, updatedAt: true,
  toolCalls: { orderBy: { createdAt: 'asc' }, select: {
    toolName: true, status: true, duration: true, startedAt: true, completedAt: true,
  } },
} satisfies Prisma.AgentRunSelect

function progress(state: AgentState) {
  return { currentStep: state.currentStep, totalInputTokens: state.budget?.tokens.promptTokens ?? 0,
    totalOutputTokens: state.budget?.tokens.completionTokens ?? 0, usageSource: state.budget?.source ?? null }
}

export function agentRepository(db: Database, timeoutMs: number) {
  const chat = chatRepository(db)
  // One lease covers a bounded runtime plus time for the terminal transaction.
  const lease = () => ({ leaseId: randomUUID(), leaseUntil: new Date(Date.now() + timeoutMs + 15000) })

  async function createRun(userId: string, input: ChatInput, model: string) {
    const owner = lease()
    const { run, history } = await chat.begin(userId, input, model, owner)
    return { run: { ...run, leaseId: owner.leaseId, version: 0 }, history }
  }

  async function claim(userId: string, id: string) {
    const owner = lease()
    return db.$transaction(async tx => {
      const scope = { userId, id, isAgent: true }
      const granted = await tx.agentRun.updateMany({
        where: { ...scope, status: 'RUNNING', leaseUntil: { lte: new Date() }, conversation: { status: 'ACTIVE' } },
        data: owner,
      })
      if (!granted.count) {
        if (!await tx.agentRun.count({ where: scope })) throw new ChatError('RUN_NOT_FOUND')
        throw new ChatError('RUN_NOT_AVAILABLE')
      }
      const row = await tx.agentRun.findFirstOrThrow({ where: scope,
        select: { conversationId: true, version: true, input: true, currentStep: true,
          totalInputTokens: true, totalOutputTokens: true, totalToolCalls: true, toolCalls: true,
          modelCalls: { orderBy: { attempt: 'asc' } } } })
      const run = { userId, id, conversationId: row.conversationId, version: row.version, leaseId: owner.leaseId }
      return { run, row }
    })
  }

  // Lock the owned row before touching children. A reclaimed worker cannot commit.
  async function owned<T>(run: Lease, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await db.$transaction(async tx => {
        const lock = await tx.agentRun.updateMany({
          where: { ...run, status: 'RUNNING', isAgent: true, leaseUntil: { gt: new Date() } },
          data: { updatedAt: new Date() },
        })
        if (lock.count !== 1) throw new AgentError('DATABASE_ERROR')
        return work(tx)
      })
    } catch { throw new AgentError('DATABASE_ERROR') }
  }

  async function updateRunProgress(tx: Tx, run: Lease, state: AgentState) {
    // Create the batch before dispatch, including calls that may never start.
    const agentRunId = run.id
    const last = state.messages.at(-1)
    if (state.status === 'WAITING_TOOL' && last && 'calls' in last) {
      await tx.toolCall.createMany({ data: last.calls.map(call => ({
        agentRunId, toolName: call.name, toolCallId: call.id, arguments: call.arguments,
      })) })
    } else {
      if (state.status === 'FAILED' || state.status === 'CANCELLED') {
        const calls = state.messages.flatMap(message => 'calls' in message ? message.calls : [])
        if (calls.length) await tx.toolCall.createMany({
          data: calls.map(call => ({ agentRunId, toolName: call.name, toolCallId: call.id, arguments: call.arguments })),
          skipDuplicates: true,
        })
      }
      await tx.toolCall.updateMany({ where: { agentRunId, status: 'PENDING' },
        data: { status: 'CANCELLED', error: 'NOT_EXECUTED', completedAt: new Date() } })
    }
    await tx.agentRun.update({ where: run, data: { ...progress(state), version: { increment: 1 } } })
    await tx.agentSnapshot.create({ data: { runId: run.id, version: run.version + 1, state: json(state) } })
  }

  function journal(run: Lease, provider: string, model: string, elapsedMs = 0): Journal {
    const start = performance.now()
    const agentRunId = run.id
    return {
      async saveSnapshot(state) {
        state.elapsedMs = elapsedMs + Math.round(performance.now() - start)
        await owned(run, tx => updateRunProgress(tx, run, state))
        run.version++
      },
      async startModel(state) {
        await owned(run, async tx => {
          await tx.agentRun.update({ where: run, data: { currentStep: state.currentStep } })
          await tx.modelCall.create({ data: { agentRunId, provider, model, step: state.currentStep, attempt: state.modelCalls } })
        })
      },
      async finishModel(state, record) {
        await owned(run, async tx => {
          const where = { agentRunId_attempt: { agentRunId, attempt: state.modelCalls }, status: 'RUNNING' as const }
          const { startedAt } = await tx.modelCall.findUniqueOrThrow({ where })
          const completedAt = new Date()
          await tx.modelCall.update({ where, data: {
            status: record.error === 'AGENT_CANCELLED' ? 'CANCELLED' : record.error ? 'FAILED' : 'SUCCEEDED',
            model: record.model ?? model, requestId: record.requestId, error: record.error,
            inputTokens: record.usage?.promptTokens, outputTokens: record.usage?.completionTokens,
            completedAt, duration: Math.max(0, completedAt.getTime() - startedAt.getTime()),
          } })
          await tx.agentRun.update({ where: run, data: progress(state) })
        })
      },
      async createToolCall(call, executionType) {
        await owned(run, async tx => {
          const key = { agentRunId, toolCallId: call.id }
          const where = { agentRunId_toolCallId: key }
          const existing = await tx.toolCall.findUnique({ where })
          const startedAt = new Date()
          if (existing?.status === 'PENDING') {
            if (existing.toolName !== call.name || existing.arguments !== call.arguments) throw new AgentError('DATABASE_ERROR')
            await tx.toolCall.update({ where, data: { startedAt, executionType, attempts: 1, status: 'RUNNING' } })
            await tx.agentRun.update({ where: run, data: { totalToolCalls: { increment: 1 } } })
          } else if (existing) {
            if (executionType !== 'READ' || existing.executionType !== 'READ' || existing.status !== 'RUNNING'
              || existing.toolName !== call.name || existing.arguments !== call.arguments) throw new AgentError('DATABASE_ERROR')
            await tx.toolCall.update({ where, data: { attempts: { increment: 1 }, startedAt } })
          } else throw new AgentError('DATABASE_ERROR')
        })
      },
      async updateToolCall(call, result) {
        await owned(run, async tx => {
          const status = result.writeStatus === 'UNKNOWN' ? 'NEEDS_REVIEW' : result.success ? 'SUCCEEDED'
            : result.error.code === 'TOOL_CANCELLED' ? 'CANCELLED' : 'FAILED'
          await tx.toolCall.update({ where: { agentRunId_toolCallId: { agentRunId, toolCallId: call.id }, status: 'RUNNING' },
            data: { status, result: json(result), completedAt: new Date(), duration: result.duration, error: result.error?.code } })
        })
      },
    }
  }

  async function updateRunStatus(run: Lease, state: AgentState, answer?: Answer, error?: string) {
    await owned(run, async tx => {
      const completedAt = new Date()
      const userId = run.userId
      const conversationId = run.conversationId
      const agentRunId = run.id
      const cancelled = state.status === 'CANCELLED'
      const unfinished = { agentRunId, status: 'RUNNING' as const }
      await tx.toolCall.updateMany({ where: { ...unfinished, executionType: 'WRITE' },
        data: { status: 'NEEDS_REVIEW', error: 'UNKNOWN_WRITE' } })
      const review = error === 'NEEDS_REVIEW' || !!await tx.toolCall.count({ where: { agentRunId, status: 'NEEDS_REVIEW' } })
      const status = review ? 'NEEDS_REVIEW' : answer ? 'SUCCEEDED' : cancelled ? 'CANCELLED' : 'FAILED'
      if (answer && (review || await tx.toolCall.count({ where: unfinished }) || await tx.modelCall.count({ where: unfinished }))) {
        throw new AgentError('DATABASE_ERROR')
      }
      const interrupted = { status: cancelled ? 'CANCELLED' as const : 'FAILED' as const, completedAt, error: error ?? 'INTERRUPTED' }
      await tx.modelCall.updateMany({ where: unfinished, data: interrupted })
      await tx.toolCall.updateMany({ where: unfinished, data: interrupted })
      await updateRunProgress(tx, run, state)
      await tx.agentRun.update({ where: { id: run.id, userId }, data: {
        status, completedAt, error: review ? 'NEEDS_REVIEW' : error, leaseId: null, leaseUntil: null,
        output: answer ? json(answer) : { durationMs: completedAt.getTime() - (state.startedAt ?? completedAt).getTime() },
      } })
      if (answer) {
        const { content, ...metrics } = answer
        await tx.conversation.update({ where: { id: conversationId, userId }, data: { updatedAt: completedAt } })
        await tx.message.create({ data: { conversationId, role: 'ASSISTANT', content, metadata: json({ ...metrics, runId: run.id }) } })
      }
    })
    run.version++
  }

  async function review(run: Lease) {
    return owned(run, async tx => {
      await tx.toolCall.updateMany({ where: { agentRunId: run.id, status: { in: ['RUNNING', 'PENDING'] } }, data: { status: 'NEEDS_REVIEW' } })
      await tx.modelCall.updateMany({ where: { agentRunId: run.id, status: 'RUNNING' }, data: { status: 'NEEDS_REVIEW' } })
      await tx.agentRun.update({ where: run, data: { status: 'NEEDS_REVIEW', error: 'NEEDS_REVIEW', leaseId: null, leaseUntil: null } })
    })
  }

  return {
    createRun, claim, journal, updateRunStatus, review,
    getLatestSnapshot: (userId: string, runId: string) => db.agentSnapshot.findFirst({
      where: { runId, run: { userId, isAgent: true } }, orderBy: { version: 'desc' },
    }),
    getRun: (userId: string, id: string) => db.agentRun.findFirst({
      where: { id, userId, isAgent: true }, select: { ...summary,
        modelCalls: { orderBy: { attempt: 'asc' }, select: { step: true, attempt: true, provider: true, model: true,
          inputTokens: true, outputTokens: true, duration: true, status: true } } },
    }),
    getRunHistory: (userId: string, interrupted = false, skip = 0) => db.agentRun.findMany({
      where: { userId, isAgent: true, ...(interrupted && { status: 'RUNNING', leaseUntil: { lte: new Date() } }) },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], select: summary, take: 30, skip,
    }),
  }
}
export type AgentRepository = ReturnType<typeof agentRepository>
