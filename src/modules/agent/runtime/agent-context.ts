import type { ModelToolDefinition } from '../tools/tool.types.js'

export interface AgentContext {
  readonly runId: string
  readonly userId: string
  readonly conversationId: string
  readonly permissions?: readonly string[]
  readonly signal: AbortSignal
}

export type Call = { id: string; name: string; arguments: string }
export type Usage = { promptTokens: number; completionTokens: number; totalTokens: number }
export type AgentMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'assistant'; content: string | null; calls: Call[] }
  | { role: 'tool'; callId: string; content: string }

export type FinalAnswer = { model?: string; requestId?: string; content: string; truncated?: boolean; usage?: Usage | null }
export type ToolDecision = { model?: string; requestId?: string; calls: Call[]; content: string | null; usage?: Usage | null }

export type AgentModel<T extends FinalAnswer> = (
  messages: AgentMessage[],
  signal: AbortSignal,
  tools: readonly ModelToolDefinition[],
  maxOutputTokens?: number,
) => Promise<T | ToolDecision>
