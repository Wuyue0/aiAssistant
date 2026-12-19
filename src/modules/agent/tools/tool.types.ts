import type { z } from 'zod'
import type { AgentContext } from '../runtime/agent-context.js'

export interface ToolMetadata {
  readonly permissions?: readonly string[]
  readonly category?: string
  readonly version?: string
}

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject, Result = unknown> {
  readonly name: string
  readonly description: string
  readonly parameters: S
  readonly metadata?: ToolMetadata
  execute(args: z.output<S>, context: AgentContext): Promise<Result>
}

// Provider-neutral projection. A later adapter can wrap this in an OpenAI function tool.
export interface ModelToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: z.core.JSONSchema.JSONSchema
}

// Preserve the type-only import path used in 6.1.
export type { ToolRegistry } from './tool-registry.js'

export interface ToolExecutor {
  execute(name: string, args: Readonly<Record<string, unknown>>, context: AgentContext): Promise<unknown>
}
