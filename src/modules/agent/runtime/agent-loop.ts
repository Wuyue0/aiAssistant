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
    const journal = this.options?.journal
    const seen = new Set<string>()
    const previous = new Map<string, Call>()
    for (const message of state.messages) {
      if ('calls' in message) for (const call of message.calls) {
        seen.add(call.id)
        previous.set(call.id, call)
      }
    }
    for (const item of state.toolCalls) {
      const call = previous.get(item.callId)
      if (!call || !item.result || !guard.observe(call, item.result, false)) throw new AgentError('LOOP_DETECTED')
    }
    const last = state.messages.at(-1)
    if (this.options?.restore && last && 'calls' in last) {
      state.status = 'WAITING_TOOL'
      await this.tools(last.calls, context, state, budget, guard)
    } else if (journal && !this.options?.restore) await journal.saveSnapshot(state)
    signal.throwIfAborted()
    const definitions = this.options?.registry.getDefinitions() ?? []
    while (state.currentStep < maxSteps) {
      signal.throwIfAborted()
      state.currentStep++
      const input = { messages: state.messages, tools: definitions }
      let remaining = 0
      const decision = await requestModel(signal, this.options?.retry ?? {}, attempt => {
        if (!journal) remaining = budget.beforeModel(input)
        return this.model(structuredClone(state.messages), attempt, definitions, remaining)
      }, journal ? {
        async start() {
          remaining = budget.beforeModel(input)
          await journal.startModel(state)
        },
        fail: error => journal.finishModel(state, { error: error.code, requestId: error.requestId }),
      } : undefined)
      try {
        budget.record(decision.usage, input, decision)
      } finally {
        await journal?.finishModel(state, decision)
      }
      signal.throwIfAborted()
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
      await this.tools(parsed.data, context, state, budget, guard)
    }
    throw new AgentError('MAX_STEPS_EXCEEDED')
  }

  private async tools(calls: Call[], context: AgentContext, state: AgentState, budget: BudgetManager, guard: LoopGuard) {
    const { signal } = context
    // Reserve a subsequent model turn to consume results.
    try {
      if (state.currentStep >= this.options!.maxSteps) throw new AgentError('MAX_STEPS_EXCEEDED')
      budget.checkBatch(calls.length)
    } catch (error) {
      for (const call of calls) this.skip(state, call)
      throw error
    }
    if (state.status !== 'WAITING_TOOL') {
      state.status = 'WAITING_TOOL'
      await this.options?.journal?.saveSnapshot(state)
    }
    const { results, failure } = await this.scheduler!.run(calls, context, guard)
    for (const [i, outcome] of results.entries()) {
      const { id: callId, name } = calls[i]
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
    await this.options?.journal?.saveSnapshot(state)
  }

  private skip(state: AgentState, call: Call) {
    state.messages.push({ role: 'tool', callId: call.id, content: '{"success":false,"error":{"code":"NOT_EXECUTED"}}' })
  }
}
