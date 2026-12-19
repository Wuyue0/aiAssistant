import type { z } from 'zod'
import type { AgentContext } from '../runtime/agent-context.js'

export interface ToolMetadata {
  readonly permissions?: readonly string[]
  readonly category?: string
  readonly version?: string
  readonly timeoutMs?: number
  readonly parallelSafe?: boolean
  readonly executionType?: 'READ' | 'WRITE'
  /** All invocations of these tool names must precede this call and succeed in this batch. */
  readonly dependsOn?: readonly string[]
}

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject, Result = unknown> {
  readonly name: string
  readonly description: string
  readonly parameters: S
  readonly metadata?: ToolMetadata
  execute(args: z.output<S>, context: AgentContext): Promise<Result>
}

// Provider-neutral projection. Provider-specific wrappers live in the LLM module.
export interface ModelToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: z.core.JSONSchema.JSONSchema
}

// Preserve the type-only import path used in 6.1.
export type { ToolRegistry } from './tool-registry.js'

export type ToolErrorCode =
  | 'TOOL_NOT_FOUND'
  | 'INVALID_ARGUMENTS'
  | 'PERMISSION_DENIED'
  | 'TOOL_TIMEOUT'
  | 'TOOL_CANCELLED'
  | 'TOOL_EXECUTION_FAILED'

export interface ToolExecutionError {
  code: ToolErrorCode
  message: string
  /** The caller can correct the request. Never implies safe automatic replay. */
  recoverable: boolean
}

export type ToolExecutionResult = {
  executionId: string
  toolName: string
  writeStatus?: 'NOT_STARTED' | 'SUCCEEDED' | 'UNKNOWN'
  duration: number // elapsed milliseconds, including validation and authorization
} & (
  | { success: true; data: unknown; error: null }
  | { success: false; data: null; error: ToolExecutionError }
)

export type ToolPermissionCheck = (
  context: AgentContext,
  tool: Readonly<ToolDefinition>,
) => boolean | Promise<boolean>

export interface ToolExecutor {
  execute(name: string, args: unknown, context: AgentContext): Promise<ToolExecutionResult>
}
