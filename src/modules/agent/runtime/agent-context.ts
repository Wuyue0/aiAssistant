import type { Prompt } from '../../llm/llm.service.js'

// One execution, one immutable identity. The caller owns cancellation.
export interface AgentContext {
  readonly runId: string
  readonly userId: string
  readonly conversationId: string
  readonly signal: AbortSignal
}

export type AgentModel<T extends { content: string }> =
  (messages: Prompt, signal: AbortSignal) => Promise<T>
