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
  const executor = new ToolExecutor(registry, { defaultTimeoutMs: config.AGENT_TOOL_TIMEOUT_MS })
  const numericOutput = z.number()
  return chatService(repo, provider, async (run, messages, signal, invoke) => {
    const context = { runId: run.id, userId: run.userId, conversationId: run.conversationId, permissions: [], signal }
    const runtime = new AgentRuntime<Answer>(context, messages, async (...args) => {
      try {
        return await invoke(...args)
      } catch (error) {
        if (error instanceof ModelError) {
          if (error.code === 'MODEL_TIMEOUT') throw new AgentError('LLM_TIMEOUT')
          if (error.code === 'CLIENT_DISCONNECTED') throw new AgentError('AGENT_CANCELLED')
          if (error.code === 'INVALID_TOOL_CALL') throw new AgentError(error.code)
          throw new AgentError('LLM_REQUEST_FAILED', error.retryable, error.afterMs)
        }
        throw new AgentError('LLM_REQUEST_FAILED')
      }
    }, {
      registry, executor, maxSteps: config.AGENT_MAX_STEPS,
      maxConcurrency: config.AGENT_MAX_CONCURRENCY,
      runTimeoutMs: config.AGENT_RUN_TIMEOUT_MS,
      retry: {
        maxRetries: config.AGENT_MAX_RETRIES, baseMs: config.AGENT_RETRY_BASE_MS,
        maxWaitMs: config.AGENT_RETRY_MAX_WAIT_MS, modelTimeoutMs: config.MODEL_TIMEOUT_MS,
      },
      limits: {
        maxModelCalls: config.AGENT_MAX_MODEL_CALLS, maxToolCalls: config.AGENT_MAX_TOOL_CALLS,
        maxInputTokens: config.AGENT_MAX_INPUT_TOKENS, maxOutputTokens: config.AGENT_MAX_OUTPUT_TOKENS,
        maxTotalTokens: config.AGENT_MAX_TOTAL_TOKENS, maxCostUsd: config.AGENT_MAX_COST_USD,
        inputUsdPerMillion: config.AGENT_INPUT_USD_PER_MILLION, outputUsdPerMillion: config.AGENT_OUTPUT_USD_PER_MILLION,
      },
      guard: {
        maxRepeatedCalls: config.AGENT_MAX_REPEATED_CALLS, maxConsecutiveFailures: config.AGENT_MAX_CONSECUTIVE_FAILURES,
      },
      publicResult: (_name, data) => numericOutput.parse(data),
    })
    const started = performance.now()
    try {
      const answer = await runtime.run()
      const { status, currentStep, modelCalls, toolCalls, budget, usage } = runtime.state
      return {
        ...answer, status, currentStep, modelCalls, toolCallCount: toolCalls.length, budget, usage,
        durationMs: Math.round(performance.now() - started),
      }
    } catch {
      const code = runtime.state.error
      if (signal.aborted || code === 'AGENT_CANCELLED') throw new ChatError('CLIENT_DISCONNECTED')
      throw new ChatError(code ?? 'AGENT_EXECUTION_FAILED')
    }
  })
}
