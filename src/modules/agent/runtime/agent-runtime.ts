import type { Prompt } from '../../llm/llm.service.js'
import type { AgentContext, AgentModel } from './agent-context.js'
import { initialState, type AgentState } from './agent-state.js'

export interface AgentRun<T> {
  readonly state: Readonly<AgentState>
  run(): Promise<T>
}

// Single use. The service owns persistence and the caller owns the AbortController.
export class AgentRuntime<T extends { content: string }> implements AgentRun<T> {
  private readonly current: AgentState
  private readonly signal: AbortSignal

  constructor(context: AgentContext, messages: Prompt, private readonly model: AgentModel<T>) {
    this.signal = context.signal
    this.current = initialState(context, messages)
  }

  get state(): Readonly<AgentState> {
    return structuredClone(this.current)
  }

  async run(): Promise<T> {
    const state = this.current
    if (state.status !== 'IDLE') throw new Error('AgentRun has already started')

    state.startedAt = new Date()
    state.status = 'RUNNING'
    try {
      this.signal.throwIfAborted()
      state.currentStep = 1
      // 真正得调用模型是这行代码 是对llm service 传递进来的
      const answer = await this.model(structuredClone(state.messages), this.signal)
      this.signal.throwIfAborted()
      state.messages.push({ role: 'assistant', content: answer.content })
      state.status = 'COMPLETED'
      return answer
    } catch (error) {
      state.status = this.signal.aborted ? 'CANCELLED' : 'FAILED'
      state.error = this.signal.aborted ? 'CANCELLED' : 'MODEL_REQUEST_FAILED'
      throw error
    } finally {
      state.completedAt = new Date()
    }
  }
}
