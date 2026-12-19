import { z } from 'zod'
import { config } from '../../config/index.js'
import type { AgentRepository, Lease } from './agent.repository.js'
import type { RestorePoint } from './runtime/journal.js'
import type { AgentMessage } from './runtime/agent-context.js'
import { restorePoint } from './agent-recovery.js'
import { prompt } from '../chat/chat.service.js'
import { ChatError, type Answer, type ChatInput, type Identity } from '../chat/chat.types.js'
import type { createModelClient } from '../llm/llm.client.js'
import { decide, ModelError } from '../llm/llm.service.js'
import { AgentRuntime } from './runtime/agent-runtime.js'
import { AgentError } from './runtime/agent-state.js'
import { basicTools } from './tools/basic-tools.js'
import { ToolExecutor } from './tools/tool-executor.js'

export function agentService(repo: AgentRepository, provider: ReturnType<typeof createModelClient>) {
  const registry = basicTools()
  const executor = new ToolExecutor(registry, { defaultTimeoutMs: config.AGENT_TOOL_TIMEOUT_MS })
  const numericOutput = z.number()
  async function execute(run: Lease, messages: AgentMessage[], signal: AbortSignal, restore?: RestorePoint) {
    if (!provider) throw new ChatError('MODEL_NOT_CONFIGURED')
    const client = provider
    const source = config.OPENAI_BASE_URL ? new URL(config.OPENAI_BASE_URL).hostname : 'api.openai.com'
    const journal = repo.journal(run, source, client.model, restore?.state.elapsedMs)
    const context = { runId: run.id, userId: run.userId, conversationId: run.conversationId, permissions: [], signal }
    const runtime = new AgentRuntime<Answer>(context, messages, async (...args) => {
      try {
        return await decide(client, ...args)
      } catch (error) {
        if (error instanceof ModelError) {
          if (error.code === 'MODEL_TIMEOUT') throw new AgentError('LLM_TIMEOUT')
          if (error.code === 'CLIENT_DISCONNECTED') throw new AgentError('AGENT_CANCELLED')
          if (error.code === 'INVALID_TOOL_CALL') throw new AgentError(error.code)
          throw new AgentError('LLM_REQUEST_FAILED', error.retryable, error.afterMs, error.requestId)
        }
        throw new AgentError('LLM_REQUEST_FAILED')
      }
    }, {
      journal, restore, registry, executor, maxSteps: config.AGENT_MAX_STEPS,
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
    let answer: Answer
    try {
      answer = await runtime.run()
    } catch {
      const elapsedMs = (restore?.state.elapsedMs ?? 0) + Math.round(performance.now() - started)
      const state = { ...runtime.state, elapsedMs }
      const code = signal.aborted || state.error === 'AGENT_CANCELLED' ? 'CLIENT_DISCONNECTED'
        : state.error ?? 'AGENT_EXECUTION_FAILED'
      await repo.updateRunStatus(run, state, undefined, code)
      throw new ChatError(code)
    }
    const state = runtime.state
    const { status, currentStep, modelCalls, toolCalls, budget, usage } = state
    const report = { ...answer, status, currentStep, modelCalls, toolCallCount: toolCalls.length, budget, usage,
      durationMs: (restore?.state.elapsedMs ?? 0) + Math.round(performance.now() - started) }
    // A commit with a lost acknowledgement must never trigger a second terminal write.
    await repo.updateRunStatus(run, { ...state, elapsedMs: report.durationMs }, report)
    return { ...report, conversationId: run.conversationId, runId: run.id }
  }

  return {
    async start(identity: Identity, input: ChatInput, signal: AbortSignal) {
      if (!provider) throw new ChatError('MODEL_NOT_CONFIGURED')
      const { run, history } = await repo.createRun(identity.userId, input, provider.model)
      return execute(run, prompt(history, input.message), signal)
    },
    async resume(userId: string, id: string, signal: AbortSignal) {
      if (!provider) throw new ChatError('MODEL_NOT_CONFIGURED')
      const claim = await repo.claim(userId, id)
      const latest = await repo.getLatestSnapshot(userId, id)
      let restore: RestorePoint
      try {
        restore = restorePoint(claim, latest, registry, provider.model)
      } catch {
        await repo.review(claim.run)
        throw new ChatError('NEEDS_REVIEW')
      }
      return execute(claim.run, restore.state.messages, signal, restore)
    },
  }
}
