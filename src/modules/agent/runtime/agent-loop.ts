import { z } from 'zod'
import type { ToolRegistry } from '../tools/tool-registry.js'
import type { ToolExecutor, ToolExecutionResult } from '../tools/tool.types.js'
import type { AgentContext, AgentModel, Call, FinalAnswer, Usage } from './agent-context.js'
import { AgentError, type AgentState } from './agent-state.js'

export interface LoopOptions {
  maxSteps: number
  registry: ToolRegistry
  executor: ToolExecutor
  // Explicitly select public fields. Never forward a raw database or SDK response.
  publicResult: (toolName: string, data: unknown) => z.core.util.JSONType
}

const batch = z.array(z.object({
  id: z.string().min(1).regex(/^\S+$/),
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  arguments: z.string(),
})).min(1)

function addUsage(state: AgentState, usage?: Usage | null) {
  if (state.modelCalls === 1) state.usage = usage ? { ...usage } : null
  else if (!usage) state.usage = null
  else if (state.usage) {
    state.usage.promptTokens += usage.promptTokens
    state.usage.completionTokens += usage.completionTokens
    state.usage.totalTokens += usage.totalTokens
  }
}

export class AgentLoop<T extends FinalAnswer> {
  constructor(private readonly model: AgentModel<T>, private readonly options?: LoopOptions) {
    if (options && (!Number.isSafeInteger(options.maxSteps) || options.maxSteps < 1)) {
      throw new RangeError('Invalid maxSteps')
    }
  }

  async run(context: AgentContext, state: AgentState): Promise<T> {
    const { signal } = context
    const maxSteps = this.options?.maxSteps ?? 1
    const seen = new Set<string>()
    signal.throwIfAborted()
    const definitions = this.options?.registry.getDefinitions() ?? []
    while (state.currentStep < maxSteps) {
      signal.throwIfAborted()
      state.currentStep++
      state.modelCalls++
      // The service injects the model. Keep provider-specific wire types outside this loop.
      const decision = await this.model(structuredClone(state.messages), signal, definitions).catch(error => {
        state.error = 'MODEL_REQUEST_FAILED'
        throw error
      })
      signal.throwIfAborted()
      addUsage(state, decision.usage)
      if (!('calls' in decision)) {
        if (!decision.content?.trim()) throw new AgentError('MODEL_REQUEST_FAILED')
        state.messages.push({ role: 'assistant', content: decision.content })
        return decision
      }

      // Validate the whole batch before the first tool can have side effects.
      const parsed = batch.safeParse(decision.calls)
      if (!parsed.success || !this.options || (decision.content !== null && typeof decision.content !== 'string')) {
        throw new AgentError('INVALID_TOOL_CALL')
      }
      for (const { id } of parsed.data) {
        if (seen.has(id)) throw new AgentError('INVALID_TOOL_CALL')
        seen.add(id)
      }
      state.messages.push({ role: 'assistant', content: decision.content, calls: parsed.data })
      // Reserve a subsequent model turn to consume results.
      if (state.currentStep === maxSteps) {
        for (const call of parsed.data) this.skip(state, call)
        throw new AgentError('STEP_LIMIT_EXCEEDED')
      }
      state.status = 'WAITING_TOOL'
      await this.executeBatch(context, state, parsed.data, this.options)
      state.status = 'RUNNING'
    }
    throw new AgentError('STEP_LIMIT_EXCEEDED')
  }

  private skip(state: AgentState, call: Call) {
    state.messages.push({ role: 'tool', callId: call.id, content: '{"success":false,"error":{"code":"NOT_EXECUTED"}}' })
  }

  private async executeBatch(context: AgentContext, state: AgentState, calls: Call[], options: LoopOptions) {
    let attempted = 0
    try {
      for (const call of calls) {
        context.signal.throwIfAborted()
        attempted++
        let safe: ToolExecutionResult
        try {
          const result = await options.executor.execute(call.name, call.arguments, context)
          if (result.toolName !== call.name) throw new AgentError('INVALID_TOOL_CALL')
          safe = result.success ? { ...result, data: options.publicResult(call.name, result.data) } : result
          const payload = safe.success ? { success: true, data: safe.data } : { success: false, error: safe.error }
          state.messages.push({ role: 'tool', callId: call.id, content: JSON.stringify(payload) })
          state.toolCalls.push({ callId: call.id, result: safe })
        } catch (error) {
          // Dispatch happened. Never mark this call as skipped or repeat it on a projection failure.
          const code = error instanceof AgentError ? error.code : 'AGENT_EXECUTION_FAILED'
          state.messages.push({ role: 'tool', callId: call.id, content: JSON.stringify({ success: false, error: { code } }) })
          state.toolCalls.push({ callId: call.id, toolName: call.name, error: code })
          throw new AgentError(code)
        }
        context.signal.throwIfAborted()
        if (!safe.success && !safe.error.recoverable) throw new AgentError(safe.error.code)
      }
    } finally {
      for (const remaining of calls.slice(attempted)) this.skip(state, remaining)
    }
  }
}
