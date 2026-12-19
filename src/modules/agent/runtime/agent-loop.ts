import { BudgetManager, type Limits } from './governance/budget-manager.js'
import { LoopGuard, type GuardOptions } from './governance/loop-guard.js'
import { requestModel, type RetryPolicy } from './governance/retry-policy.js'
import { z } from 'zod'
import { ToolScheduler, type SchedulingOptions } from '../tools/tool-scheduler.js'

import type { AgentContext, AgentModel, Call, FinalAnswer } from './agent-context.js'
import { AgentError, type AgentState } from './agent-state.js'

export interface LoopOptions extends SchedulingOptions {
  limits?: Limits
  retry?: RetryPolicy
  guard?: GuardOptions
  maxSteps: number
  runTimeoutMs?: number
}

const batch = z.array(z.object({
  id: z.string().min(1).regex(/^\S+$/),
  name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  arguments: z.string(),
})).min(1)

export class AgentLoop<T extends FinalAnswer> {
  private readonly scheduler?: ToolScheduler

  constructor(private readonly model: AgentModel<T>, private readonly options?: LoopOptions) {
    if (options) this.scheduler = new ToolScheduler(options)
    if (options && (!Number.isSafeInteger(options.maxSteps) || options.maxSteps < 1)) {
      throw new RangeError('Invalid maxSteps')
    }
  }

  async run(context: AgentContext, state: AgentState): Promise<T> {
    const { signal } = context
    const maxSteps = this.options?.maxSteps ?? 1
    const budget = new BudgetManager(state, this.options?.limits)
    const guard = new LoopGuard(this.options?.guard)
    const seen = new Set<string>()
    signal.throwIfAborted()
    const definitions = this.options?.registry.getDefinitions() ?? []
    while (state.currentStep < maxSteps) {
      signal.throwIfAborted()
      state.currentStep++
      const input = { messages: state.messages, tools: definitions }
      const decision = await requestModel(signal, this.options?.retry ?? {}, attempt => {
        const remaining = budget.beforeModel(input)
        return this.model(structuredClone(state.messages), attempt, definitions, remaining)
      })
      signal.throwIfAborted()
      budget.record(decision.usage, input, decision)
      if (!('calls' in decision)) {
        if (decision.truncated) throw new AgentError('BUDGET_EXCEEDED')
        if (!decision.content?.trim()) throw new AgentError('LLM_REQUEST_FAILED')
        state.messages.push({ role: 'assistant', content: decision.content })
        return decision
      }

      // Validate the whole batch before the first tool can have side effects.
      const parsed = batch.safeParse(decision.calls)
      if (!parsed.success || !this.scheduler || (decision.content !== null && typeof decision.content !== 'string')) {
        throw new AgentError('INVALID_TOOL_CALL')
      }
      for (const { id } of parsed.data) {
        if (seen.has(id)) throw new AgentError('INVALID_TOOL_CALL')
        seen.add(id)
      }
      state.messages.push({ role: 'assistant', content: decision.content, calls: parsed.data })
      // Reserve a subsequent model turn to consume results.
      try {
        if (state.currentStep === maxSteps) throw new AgentError('MAX_STEPS_EXCEEDED')
        budget.checkBatch(parsed.data.length)
      } catch (error) {
        for (const call of parsed.data) this.skip(state, call)
        throw error
      }
      state.status = 'WAITING_TOOL'
      const { results, failure } = await this.scheduler.run(parsed.data, context, guard)
      for (const [i, outcome] of results.entries()) {
        const { id: callId, name } = parsed.data[i]
        if ('result' in outcome) {
          const { result } = outcome
          state.toolCalls.push({ callId, result })
          const payload = result.success ? { success: true, data: result.data } : { success: false, error: result.error }
          state.messages.push({ role: 'tool', callId, content: JSON.stringify(payload) })
        } else {
          if ('error' in outcome) state.toolCalls.push({ callId, toolName: name, error: outcome.error })
          const code = 'error' in outcome ? outcome.error : outcome.skipped
          state.messages.push({ role: 'tool', callId, content: JSON.stringify({ success: false, error: { code } }) })
        }
      }
      signal.throwIfAborted()
      if (failure) throw new AgentError(failure)
      state.status = 'RUNNING'
    }
    throw new AgentError('MAX_STEPS_EXCEEDED')
  }

  private skip(state: AgentState, call: Call) {
    state.messages.push({ role: 'tool', callId: call.id, content: '{"success":false,"error":{"code":"NOT_EXECUTED"}}' })
  }
}
