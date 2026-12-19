import type { AgentContext, AgentMessage, Usage } from './agent-context.js'
import type { ToolErrorCode, ToolExecutionResult } from '../tools/tool.types.js'

export type AgentStatus = 'IDLE' | 'RUNNING' | 'WAITING_TOOL' | 'COMPLETED' | 'FAILED' | 'CANCELLED'
export type AgentFailure = ToolErrorCode | 'INVALID_TOOL_CALL' | 'MAX_STEPS_EXCEEDED'
  | 'AGENT_RUN_TIMEOUT' | 'LLM_REQUEST_FAILED' | 'LLM_TIMEOUT' | 'AGENT_CANCELLED'
  | 'DATABASE_ERROR' | 'BUDGET_EXCEEDED' | 'LOOP_DETECTED' | 'AGENT_EXECUTION_FAILED'

export class AgentError extends Error {
  constructor(readonly code: AgentFailure, readonly retryable = false, readonly retryAfterMs?: number, readonly requestId?: string) { super(code) }
}

export interface AgentState extends Pick<AgentContext, 'runId' | 'userId' | 'conversationId'> {
  status: AgentStatus
  currentStep: number
  modelCalls: number
  toolCalls: (
    | { callId: string; result: ToolExecutionResult }
    | { callId: string; toolName: string; error: AgentFailure; result?: never }
  )[]
  usage: Usage | null
  budget?: { tokens: Usage; source: 'actual' | 'estimated' | 'mixed'; costUsd: number | null }
  messages: AgentMessage[]
  elapsedMs?: number
  startedAt: Date | null
  completedAt: Date | null
  error: AgentFailure | null
}

export function initialState(context: AgentContext, messages: AgentMessage[]): AgentState {
  const { runId, userId, conversationId } = context
  return {
    runId, userId, conversationId,
    status: 'IDLE', currentStep: 0, modelCalls: 0, toolCalls: [], usage: null,
    messages: structuredClone(messages),
    startedAt: null, completedAt: null, error: null,
  }
}
