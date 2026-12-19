import { z } from 'zod'
import { config } from '../../config/index.js'
import type { chatRepository } from '../chat/chat.repository.js'
import { chatService } from '../chat/chat.service.js'
import { ChatError, type Answer } from '../chat/chat.types.js'
import type { createModelClient } from '../llm/llm.client.js'
import { ModelError } from '../llm/llm.service.js'
import { AgentRuntime } from './runtime/agent-runtime.js'
import { AgentError } from './runtime/agent-state.js'
import { basicTools } from './tools/basic-tools.js'
import { ToolExecutor } from './tools/tool-executor.js'

export function agentService(repo: ReturnType<typeof chatRepository>, provider: ReturnType<typeof createModelClient>) {
  const registry = basicTools()
  const executor = new ToolExecutor(registry)
  const numericOutput = z.number()
  return chatService(repo, provider, async (run, messages, signal, invoke) => {
    const context = { runId: run.id, userId: run.userId, conversationId: run.conversationId, permissions: [], signal }
    const runtime = new AgentRuntime<Answer>(context, messages, async (...args) => {
      try {
        return await invoke(...args)
      } catch (error) {
        if (error instanceof ModelError) {
          throw new AgentError(error.code === 'CLIENT_DISCONNECTED' ? 'CANCELLED' : error.code)
        }
        throw new AgentError('MODEL_REQUEST_FAILED')
      }
    }, {
      registry, executor, maxSteps: config.AGENT_MAX_STEPS,
      publicResult: (_name, data) => numericOutput.parse(data),
    })
    const started = performance.now()
    try {
      const answer = await runtime.run()
      const { status, currentStep, modelCalls, toolCalls, usage } = runtime.state
      return {
        ...answer, status, currentStep, modelCalls, toolCallCount: toolCalls.length, usage,
        durationMs: Math.round(performance.now() - started),
      }
    } catch {
      const code = runtime.state.error
      if (signal.aborted || code === 'CANCELLED') throw new ChatError('CLIENT_DISCONNECTED')
      throw new ChatError(code ?? 'AGENT_EXECUTION_FAILED')
    }
  })
}
