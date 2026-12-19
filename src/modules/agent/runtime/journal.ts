import type { AgentState, AgentFailure } from './agent-state.js'
import type { Call, Usage } from './agent-context.js'
import type { ToolExecutionResult } from '../tools/tool.types.js'

export interface ModelRecord {
  model?: string
  requestId?: string
  usage?: Usage | null
  error?: AgentFailure
}

export interface Journal {
  saveSnapshot(state: AgentState): Promise<void>
  startModel(state: AgentState): Promise<void>
  finishModel(state: AgentState, record: ModelRecord): Promise<void>
  createToolCall(call: Call, type?: 'READ' | 'WRITE'): Promise<void>
  updateToolCall(call: Call, result: ToolExecutionResult): Promise<void>
}

export interface RestorePoint {
  state: AgentState
  cached: Map<string, ToolExecutionResult>
}
