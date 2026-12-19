import type { chatRepository } from '../chat/chat.repository.js'
import { chatService } from '../chat/chat.service.js'
import type { createModelClient } from '../llm/llm.client.js'
import { AgentRuntime } from './runtime/agent-runtime.js'

export function agentService(repo: ReturnType<typeof chatRepository>, provider: ReturnType<typeof createModelClient>) {
  return chatService(repo, provider, async (run, messages, signal, invoke) => {
    const context = { runId: run.id, userId: run.userId, conversationId: run.conversationId, signal }
    const runtime = new AgentRuntime(context, messages, invoke)
    const answer = await runtime.run()
    const { status, currentStep } = runtime.state
    return { ...answer, status, currentStep }
  })
}
