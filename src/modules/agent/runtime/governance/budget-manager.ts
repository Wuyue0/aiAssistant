import type { Usage } from '../agent-context.js'
import { AgentError, type AgentState } from '../agent-state.js'

export interface Limits {
  maxModelCalls?: number
  maxToolCalls?: number
  maxInputTokens?: number
  maxOutputTokens?: number
  maxTotalTokens?: number
  maxCostUsd?: number
  inputUsdPerMillion?: number
  outputUsdPerMillion?: number
}

export function estimateTokens(value: unknown) {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3)
}

export function estimateUsage(input: unknown, output: unknown): Usage {
  const promptTokens = estimateTokens(input)
  const completionTokens = estimateTokens(output)
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
}

export class BudgetManager {
  private readonly tokens = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
  private estimated = 0
  private actual = 0

  constructor(private state: AgentState, private limits: Limits = {}) {
    if (state.budget) {
      Object.assign(this.tokens, state.budget.tokens)
      this.actual = Number(state.budget.source !== 'estimated')
      this.estimated = Number(state.budget.source !== 'actual')
    }
    if (limits.maxCostUsd !== undefined && this.cost(1, 1) === null) throw new RangeError('Missing model prices')
  }

  private cost(input: number, output: number) {
    const { inputUsdPerMillion, outputUsdPerMillion } = this.limits
    if (inputUsdPerMillion === undefined || outputUsdPerMillion === undefined) return null
    return (input * inputUsdPerMillion + output * outputUsdPerMillion) / 1_000_000
  }

  beforeModel(input: unknown) {
    const l = this.limits
    const prompt = this.tokens.promptTokens + estimateTokens(input)
    let remaining = Math.min((l.maxOutputTokens ?? 32000) - this.tokens.completionTokens,
      (l.maxTotalTokens ?? 128000) - this.tokens.totalTokens - (prompt - this.tokens.promptTokens))
    if (l.maxCostUsd !== undefined) {
      const left = l.maxCostUsd - this.cost(prompt, this.tokens.completionTokens)!
      if (left <= 0) throw new AgentError('BUDGET_EXCEEDED')
      if (l.outputUsdPerMillion) remaining = Math.min(remaining, Math.floor(left * 1e6 / l.outputUsdPerMillion))
    }
    if (remaining < 1 || prompt > (l.maxInputTokens ?? 100000) || this.state.modelCalls >= (l.maxModelCalls ?? 16)) {
      throw new AgentError('BUDGET_EXCEEDED')
    }
    this.state.modelCalls++
    return remaining
  }

  record(usage: Usage | null | undefined, input: unknown, output: unknown) {
    const valid = usage && [usage.promptTokens, usage.completionTokens, usage.totalTokens]
      .every(n => Number.isSafeInteger(n) && n >= 0) && usage.totalTokens >= usage.promptTokens + usage.completionTokens
    const delta = valid ? usage : estimateUsage(input, output)
    if (valid) this.actual++
    else this.estimated++
    const t = this.tokens
    t.promptTokens += delta.promptTokens
    t.completionTokens += delta.completionTokens
    t.totalTokens += delta.totalTokens
    const costUsd = this.cost(t.promptTokens, t.completionTokens)
    const source = !this.estimated ? 'actual' : this.actual ? 'mixed' : 'estimated'
    this.state.budget = { tokens: { ...t }, source, costUsd }
    this.state.usage = source === 'actual' ? { ...t } : null
    const l = this.limits
    if (t.promptTokens >= (l.maxInputTokens ?? 100000) || t.completionTokens >= (l.maxOutputTokens ?? 32000)
      || t.totalTokens >= (l.maxTotalTokens ?? 128000) || (l.maxCostUsd !== undefined && costUsd! >= l.maxCostUsd)) {
      throw new AgentError('BUDGET_EXCEEDED')
    }
  }

  checkBatch(size: number) {
    if (this.state.toolCalls.length + size > (this.limits.maxToolCalls ?? 32)
      || this.state.modelCalls >= (this.limits.maxModelCalls ?? 16)) throw new AgentError('BUDGET_EXCEEDED')
  }
}
