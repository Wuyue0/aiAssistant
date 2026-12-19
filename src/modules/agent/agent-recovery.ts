import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { AgentRepository } from './agent.repository.js'
import type { RestorePoint } from './runtime/journal.js'
import type { ToolRegistry } from './tools/tool-registry.js'
import type { ToolExecutionResult } from './tools/tool.types.js'

const count = z.int().nonnegative()
const tokens = z.object({ promptTokens: count, completionTokens: count, totalTokens: count })
const call = z.object({ id: z.string().regex(/^\S+$/), name: z.string().min(1), arguments: z.string() })
// Only the current public numeric READ tools are eligible for replay.
const result = z.object({ success: z.literal(true), toolName: z.string(), executionId: z.uuid(),
  duration: count, data: z.number(), error: z.null() })
const snapshot = z.object({
  elapsedMs: count.optional(), runId: z.uuid(), userId: z.uuid(), conversationId: z.uuid(), currentStep: count, modelCalls: count,
  startedAt: z.iso.datetime().transform(value => new Date(value)), completedAt: z.null(), error: z.null(),
  status: z.enum(['RUNNING', 'WAITING_TOOL']), usage: tokens.nullable(),
  budget: z.object({ tokens, source: z.enum(['actual', 'mixed', 'estimated']), costUsd: z.number().nullable() }).optional(),
  toolCalls: z.array(z.object({ callId: z.string(), result })),
  messages: z.array(z.union([
    z.strictObject({ role: z.literal('assistant'), content: z.string().nullable(), calls: z.array(call).min(1) }),
    z.strictObject({ role: z.enum(['system', 'user', 'assistant']), content: z.string() }),
    z.strictObject({ role: z.literal('tool'), callId: z.string(), content: z.string() }),
  ])).min(1),
})

type Claim = Awaited<ReturnType<AgentRepository['claim']>>
type Snapshot = Awaited<ReturnType<AgentRepository['getLatestSnapshot']>>

export function restorePoint({ run, row }: Claim, latest: Snapshot, registry: ToolRegistry, model: string): RestorePoint {
  const state = snapshot.parse(latest?.state)
  const input = z.object({ model: z.string(), message: z.string() }).parse(row.input)
  const lastUser = state.messages.findLast(m => m.role === 'user')
  if (latest?.version !== run.version || state.runId !== run.id || state.userId !== run.userId
    || state.conversationId !== row.conversationId || input.model !== model || lastUser?.content !== input.message
    || state.modelCalls !== row.modelCalls.length || state.currentStep !== row.currentStep
    || row.modelCalls.some((m, i) => m.attempt !== i + 1 || !['SUCCEEDED', 'FAILED'].includes(m.status))
    || row.modelCalls.filter(m => m.status === 'SUCCEEDED').length !== state.currentStep
    || row.modelCalls.filter(m => m.status === 'SUCCEEDED').some((m, i) => m.step !== i + 1)
    || (state.currentStep > 0 && !state.budget)
    || state.messages.at(0)?.role !== 'system'
    || row.totalToolCalls !== row.toolCalls.filter(t => t.attempts > 0).length
    || (state.budget?.tokens.promptTokens ?? 0) !== row.totalInputTokens
    || (state.budget?.tokens.completionTokens ?? 0) !== row.totalOutputTokens) throw Error('Inconsistent checkpoint')

  const cached = new Map<string, ToolExecutionResult>()
  const rows = new Map(row.toolCalls.map(tool => [tool.toolCallId, tool]))
  const seen = new Set<string>()
  let completed = 0
  let batches = 0
  let waiting = false
  for (let i = 0; i < state.messages.length; i++) {
    const message = state.messages[i]
    if (!('calls' in message)) {
      if (message.role === 'tool' || batches || (i > 0 && message.role === 'system')) throw Error('Unexpected message')
      continue
    }
    if (!batches && state.messages[i - 1]?.role !== 'user') throw Error('Missing input')
    batches++
    waiting = i === state.messages.length - 1
    for (const item of message.calls) {
      const tool = registry.get(item.name)
      if (seen.has(item.id) || tool?.metadata?.executionType !== 'READ' || tool.metadata.permissions?.length
        || !['add_numbers', 'multiply_numbers'].includes(item.name)
        || !tool.parameters.safeParse(JSON.parse(item.arguments)).success) throw Error('Unsafe tool')
      seen.add(item.id)
      const record = rows.get(item.id)
      if (!record || record.toolName !== item.name || record.arguments !== item.arguments) throw Error('Tool mismatch')
      rows.delete(item.id)
      if (waiting && record.status === 'PENDING' && !record.executionType && record.attempts === 0 && !record.result) continue
      if (record.executionType !== 'READ') throw Error('Unsafe execution type')
      if (waiting && record.status === 'RUNNING' && record.attempts === 1 && !record.result) continue
      if (record?.status !== 'SUCCEEDED') throw Error('Unconfirmed tool')
      const saved = result.parse(record.result)
      if (saved.toolName !== item.name) throw Error('Tool name mismatch')
      if (waiting) cached.set(item.id, saved)
      else {
        const reply = state.messages[++i]
        const logged = state.toolCalls[completed++]
        if (reply?.role !== 'tool' || reply.callId !== item.id || logged?.callId !== item.id
          || !isDeepStrictEqual(saved, logged.result)
          || !isDeepStrictEqual(JSON.parse(reply.content), { success: true, data: saved.data })) throw Error('Result mismatch')
      }
    }
  }
  if ((!batches && state.messages.at(-1)?.role !== 'user') || rows.size || completed !== state.toolCalls.length || batches !== state.currentStep
    || waiting !== (state.status === 'WAITING_TOOL')) throw Error('Incomplete checkpoint')
  return { state, cached }
}
