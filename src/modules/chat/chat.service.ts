import type { AgentModel } from '../agent/runtime/agent-context.js'
import { z } from 'zod'
import { complete, decide, ModelError, type Prompt } from '../llm/llm.service.js'
import type { createModelClient } from '../llm/llm.client.js'
import type { chatRepository } from './chat.repository.js'
import { ChatError, type Answer, type ChatEvents, type ChatInput, type Identity } from './chat.types.js'

const turn = z.object({
  input: z.object({ message: z.string() }),
  output: z.object({ content: z.string() }),
})

function prompt(history: unknown[], message: string): Prompt {
  const messages: Prompt = []
  let remaining = 24000
  for (const row of history) {
    const parsed = turn.safeParse(row)
    if (!parsed.success) continue
    const { input, output } = parsed.data
    remaining -= input.message.length + output.content.length
    if (remaining < 0) break
    messages.unshift({ role: 'user', content: input.message }, { role: 'assistant', content: output.content })
  }
  return [
    { role: 'system', content: '你是企业 AI 助手。使用用户的语言准确回答问题，不确定时说明限制，不要索取凭证或密钥。' },
    ...messages,
    { role: 'user', content: message },
  ]
}

type Begin = ReturnType<typeof chatRepository>['begin']
type ExecuteTurn = (
  run: Awaited<ReturnType<Begin>>['run'],
  messages: Prompt,
  signal: AbortSignal,
  invoke: AgentModel<Answer>,
) => ReturnType<typeof complete>

export function chatService(
  repo: ReturnType<typeof chatRepository>,
  provider: ReturnType<typeof createModelClient>,
  execute?: ExecuteTurn,
) {
  return async (identity: Identity, input: ChatInput, signal: AbortSignal, events?: ChatEvents) => {
    if (!provider) throw new ChatError('MODEL_NOT_CONFIGURED')
    const { run, history } = await repo.begin(identity.userId, input, provider.model)
    const start = performance.now()
    try {
      await events?.start(run.conversationId)
      signal.throwIfAborted()
      const messages = prompt(history, input.message)
      const invoke: AgentModel<Answer> = (items, abort, tools, limit) => decide(provider, items, abort, tools, limit)
      const answer = execute
        ? await execute(run, messages, signal, invoke)
        : await complete(provider, messages, signal, events?.delta)
      signal.throwIfAborted()
      await repo.finish(run, answer)
      return { conversationId: run.conversationId, runId: run.id, ...answer }
    } catch (error) {
      const failure = error instanceof ChatError ? error
        : error instanceof ModelError ? new ChatError(error.code)
        : signal.aborted ? new ChatError('CLIENT_DISCONNECTED') : new ChatError('DATABASE_ERROR')
      await repo.fail(run, failure.code, Math.round(performance.now() - start))
      throw failure
    }
  }
}
