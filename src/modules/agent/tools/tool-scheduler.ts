import type { Journal, RestorePoint } from '../runtime/journal.js'
import { callKey, type LoopGuard } from '../runtime/governance/loop-guard.js'
import type { z } from 'zod'
import type { AgentContext, Call } from '../runtime/agent-context.js'
import type { AgentFailure } from '../runtime/agent-state.js'
import type { ToolRegistry } from './tool-registry.js'
import type { ToolExecutionResult, ToolExecutor, ToolMetadata } from './tool.types.js'

export interface SchedulingOptions {
  journal?: Journal
  restore?: RestorePoint
  registry: ToolRegistry
  executor: ToolExecutor
  maxConcurrency?: number
  // Only explicitly projected JSON data can enter model history.
  publicResult: (toolName: string, data: unknown) => z.core.util.JSONType
}

type Outcome =
  | { result: ToolExecutionResult }
  | { error: AgentFailure }
  | { skipped: 'NOT_EXECUTED' | 'DEPENDENCY_FAILED' }

function independent(meta?: ToolMetadata) {
  return meta?.executionType === 'READ' && meta.parallelSafe === true && !meta.dependsOn?.length
}

function dependenciesMet(names: readonly string[], calls: Call[], results: Outcome[], index: number) {
  return names.every(name => {
    let found = false
    for (const [i, call] of calls.entries()) {
      if (call.name !== name) continue
      const prior = results[i]
      if (i >= index || !('result' in prior) || !prior.result.success) return false
      found = true
    }
    return found
  })
}

export class ToolScheduler {
  private readonly limit: number

  constructor(private readonly options: SchedulingOptions) {
    this.limit = options.maxConcurrency ?? 4
    if (!Number.isInteger(this.limit) || this.limit < 1 || this.limit > 32) {
      throw new RangeError('maxConcurrency must be between 1 and 32')
    }
  }

  async run(calls: Call[], parent: AgentContext, guard?: LoopGuard) {
    const results: Outcome[] = calls.map(() => ({ skipped: 'NOT_EXECUTED' }))
    const tools = calls.map(call => this.options.registry.get(call.name))
    const stop = new AbortController()
    const signal = AbortSignal.any([parent.signal, stop.signal])
    const context = { ...parent, signal }
    let failure: AgentFailure | undefined
    const halt = (code: AgentFailure) => {
      failure ??= code
      stop.abort()
    }

    // Each serial call is a barrier. Never let a later read overtake a write.
    let next = 0
    while (next < calls.length && !signal.aborted) {
      const first = next
      const meta = tools[first]?.metadata
      if (meta?.dependsOn?.length && !dependenciesMet(meta.dependsOn, calls, results, first)) {
        results[next++] = { skipped: 'DEPENDENCY_FAILED' }
        continue
      }
      let end = first + 1
      if (independent(meta)) {
        // Identical reads must observe their predecessor before guard evaluation.
        const keys = new Set([callKey(calls[first])])
        while (end < calls.length && independent(tools[end]?.metadata)) {
          const key = callKey(calls[end])
          if (keys.has(key)) break
          keys.add(key)
          end++
        }
      }

      // Workers pull indices only when free. Results stay in request order.
      let observed = first
      const worker = async () => {
        while (!signal.aborted && next < end) {
          const i = next++
          const call = calls[i]
          // A queued call must never pick up a replacement with a different policy.
          if (this.options.registry.get(call.name) !== tools[i]) {
            halt('AGENT_EXECUTION_FAILED')
            return
          }
          if (guard && !guard.allow(call, tools[i]?.metadata?.executionType === 'WRITE')) {
            halt('LOOP_DETECTED')
            return
          }
          const outcome = await this.recordedDispatch(call, context, tools[i])
          results[i] = outcome
          if ('error' in outcome) halt(outcome.error)
          if ('result' in outcome && !outcome.result.success && !outcome.result.error.recoverable) {
            halt(outcome.result.error.code)
          }
          // Count consecutive failures in protocol order even if reads finish out of order.
          while (guard && observed < next && !signal.aborted) {
            const done = results[observed]
            if (!('result' in done)) break
            const write = tools[observed]?.metadata?.executionType === 'WRITE'
            if (!guard.observe(calls[observed], done.result, write)) halt('LOOP_DETECTED')
            observed++
          }
        }
      }
      const workers = Array.from({ length: Math.min(this.limit, end - first) }, worker)
      const settled = await Promise.allSettled(workers)
      if (settled.some(item => item.status === 'rejected')) halt('AGENT_EXECUTION_FAILED')
    }
    return { results, failure }
  }

  private async recordedDispatch(call: Call, context: AgentContext, tool: ReturnType<ToolRegistry['get']>): Promise<Outcome> {
    const { journal, restore, registry } = this.options
    const cached = restore?.cached.get(call.id)
    if (cached) return { result: cached }
    try {
      if (journal) await journal.createToolCall(call, tool?.metadata?.executionType)
      if (registry.get(call.name) !== tool) return { error: 'AGENT_EXECUTION_FAILED' }
      const outcome = await this.dispatch(call, context, tool?.metadata)
      if (journal && 'result' in outcome) await journal.updateToolCall(call, outcome.result)
      return outcome
    } catch {
      return { error: 'DATABASE_ERROR' }
    }
  }

  private async dispatch(call: Call, context: AgentContext, meta?: ToolMetadata): Promise<Outcome> {
    try {
      const result = await this.options.executor.execute(call.name, call.arguments, context)
      if (result.toolName !== call.name) return { error: 'INVALID_TOOL_CALL' }
      if (result.success) {
        const data = this.options.publicResult(call.name, result.data)
        return { result: { ...result, data } }
      }
      const { code } = result.error
      // A failed read may be reported to the model. Never replay a write on timeout.
      const recoverable = code === 'INVALID_ARGUMENTS' || code === 'TOOL_NOT_FOUND'
        || (meta?.executionType === 'READ' && (code === 'TOOL_TIMEOUT' || code === 'TOOL_EXECUTION_FAILED'))
      return { result: { ...result, error: { ...result.error, recoverable } } }
    } catch {
      return { error: 'AGENT_EXECUTION_FAILED' }
    }
  }
}
