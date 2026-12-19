import type { Prompt } from '../../llm/llm.service.js'
import type { AgentContext } from './agent-context.js'

export type AgentStatus =
  | 'IDLE'
  | 'RUNNING'
  | 'WAITING_TOOL'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'

export interface AgentState extends Pick<AgentContext, 'runId' | 'userId' | 'conversationId'> {
  status: AgentStatus
  currentStep: number
  messages: Prompt
  startedAt: Date | null
  completedAt: Date | null
  error: 'MODEL_REQUEST_FAILED' | 'CANCELLED' | null
}

export function initialState(context: AgentContext, messages: Prompt): AgentState {
  const { runId, userId, conversationId } = context
  return {
    runId, userId, conversationId,
    status: 'IDLE',
    currentStep: 0,
    messages: structuredClone(messages),
    startedAt: null,
    completedAt: null,
    error: null,
  }
}
