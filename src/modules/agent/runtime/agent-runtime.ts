import { deadline } from './governance/timeout-manager.js'
import type { AgentContext, AgentMessage, AgentModel, FinalAnswer } from './agent-context.js'
import { AgentError, initialState, type AgentState } from './agent-state.js'
import { AgentLoop, type LoopOptions } from './agent-loop.js'

export interface AgentRun<T> {
  readonly state: Readonly<AgentState>
  cancel(): void
  run(): Promise<T>
}

// Single use. The service owns persistence and the caller owns the AbortController.
export class AgentRuntime<T extends FinalAnswer> implements AgentRun<T> {
  private readonly cancellation = new AbortController()
  private readonly current: AgentState
  private readonly loop: AgentLoop<T>
  private readonly timeoutMs: number

  constructor(
    private readonly context: AgentContext,
    messages: AgentMessage[],
    model: AgentModel<T>,
    options?: LoopOptions,
  ) {
    this.current = options?.restore ? structuredClone(options.restore.state) : initialState(context, messages)
    this.current.status = 'IDLE'
    this.loop = new AgentLoop(model, options)
    this.timeoutMs = options?.runTimeoutMs ?? 120_000
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 3_600_000) {
      throw new RangeError('Invalid runTimeoutMs')
    }
  }

  get state(): Readonly<AgentState> {
    return structuredClone(this.current)
  }

  cancel() {
    if (!this.current.completedAt) this.cancellation.abort()
  }

  async run(): Promise<T> {
    const state = this.current
    if (state.status !== 'IDLE') throw new Error('AgentRun has already started')
    state.startedAt ??= new Date()
    state.status = 'RUNNING'
    const timeout = new AgentError('AGENT_RUN_TIMEOUT')
    const parent = AbortSignal.any([this.context.signal, this.cancellation.signal])
    const remaining = this.timeoutMs - (state.elapsedMs ?? 0)
    const timer = deadline(parent, Math.max(1, remaining), timeout)
    const { signal } = timer
    try {
      if (remaining <= 0) throw timeout
      const answer = await this.loop.run({ ...this.context, signal }, state)
      timer.check()
      state.status = 'COMPLETED'
      return answer
    } catch (error) {
      const timedOut = signal.reason === timeout
      const cancelled = signal.aborted && !timedOut
      state.status = cancelled ? 'CANCELLED' : 'FAILED'
      state.error = timedOut ? 'AGENT_RUN_TIMEOUT' : cancelled ? 'AGENT_CANCELLED'
        : error instanceof AgentError ? error.code : state.error ?? 'AGENT_EXECUTION_FAILED'
      if (timedOut) throw timeout
      if (cancelled) throw signal.reason
      throw error
    } finally {
      timer.close()
      state.completedAt = new Date()
    }
  }
}
