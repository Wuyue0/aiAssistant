import type { AgentContext, AgentMessage, AgentModel, FinalAnswer } from './agent-context.js'
import { AgentError, initialState, type AgentState } from './agent-state.js'
import { AgentLoop, type LoopOptions } from './agent-loop.js'

export interface AgentRun<T> {
  readonly state: Readonly<AgentState>
  run(): Promise<T>
}

// Single use. The service owns persistence and the caller owns the AbortController.
export class AgentRuntime<T extends FinalAnswer> implements AgentRun<T> {
  private readonly current: AgentState
  private readonly loop: AgentLoop<T>

  constructor(
    private readonly context: AgentContext,
    messages: AgentMessage[],
    model: AgentModel<T>,
    options?: LoopOptions,
  ) {
    this.current = initialState(context, messages)
    this.loop = new AgentLoop(model, options)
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
      const answer = await this.loop.run(this.context, state)
      this.context.signal.throwIfAborted()
      state.status = 'COMPLETED'
      return answer
    } catch (error) {
      state.status = this.context.signal.aborted ? 'CANCELLED' : 'FAILED'
      state.error = this.context.signal.aborted ? 'CANCELLED'
        : error instanceof AgentError ? error.code : state.error ?? 'AGENT_EXECUTION_FAILED'
      throw error
    } finally {
      state.completedAt = new Date()
    }
  }
}
