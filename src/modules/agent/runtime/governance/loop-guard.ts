import type { Call } from '../agent-context.js'
import type { ToolExecutionResult } from '../../tools/tool.types.js'

export interface GuardOptions {
  maxRepeatedCalls?: number
  maxConsecutiveFailures?: number
}

function canonical(value: unknown) {
  return JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
}

export function callKey(call: Call) {
  let args: unknown = call.arguments
  try { args = JSON.parse(call.arguments) } catch { /* Compare malformed input literally. */ }
  return canonical([call.name, args])
}

export class LoopGuard {
  private failures = 0
  private history = new Map<string, { output: string; count: number }>()
  private writes = new Set<string>()

  constructor(private options: GuardOptions = {}) {}

  allow(call: Call, write: boolean) {
    const id = callKey(call)
    if (write && this.writes.has(id)) return false
    return (this.history.get(id)?.count ?? 0) < (this.options.maxRepeatedCalls ?? 3)
  }

  // Compare projected results only, ignoring execution IDs and elapsed time.
  observe(call: Call, result: ToolExecutionResult, write: boolean) {
    const id = callKey(call)
    if (write && result.success) this.writes.add(id)
    const output = canonical(result.success ? ['ok', result.data] : ['error', result.error.code])
    const prior = this.history.get(id)
    const count = prior?.output === output ? prior.count + 1 : 1
    this.history.set(id, { output, count })
    this.failures = result.success ? 0 : this.failures + 1
    return this.failures < (this.options.maxConsecutiveFailures ?? 5)
  }
}
