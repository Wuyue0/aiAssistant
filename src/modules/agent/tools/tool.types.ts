import type { AgentContext } from '../runtime/agent-context.js'

// Contracts only. No tool is registered or executed in 6.1.
export interface ToolRegistry {
  has(name: string): boolean
}

export interface ToolExecutor {
  execute(name: string, args: Readonly<Record<string, unknown>>, context: AgentContext): Promise<unknown>
}
