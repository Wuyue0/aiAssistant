import { z } from 'zod'
import { toModelDefinition } from './tool.schema.js'
import type { ModelToolDefinition, ToolDefinition } from './tool.types.js'

const text = z.string().trim().min(1)
const metadataSchema = z.strictObject({
  permissions: z.array(text).readonly().optional(),
  category: text.optional(),
  version: text.optional(),
  parallelSafe: z.boolean().optional(),
  executionType: z.enum(['READ', 'WRITE']).optional(),
  dependsOn: z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).readonly().optional(),
  timeoutMs: z.int().min(1).max(2_147_483_647).optional(),
}).readonly()

type RegisteredTool = Readonly<ToolDefinition>

function snapshot(schema: z.ZodObject) {
  // Zod lazily installs methods on schema instances. Protect the shape instead.
  const copy = schema.clone({ ...schema.def, shape: { ...schema.shape } })
  Object.freeze(copy.shape)
  const meta = schema.meta()
  if (meta) z.globalRegistry.add(copy, meta)
  return copy
}

export class ToolRegistry {
  readonly #tools = new Map<string, RegisteredTool>()

  register<S extends z.ZodObject, R>(tool: ToolDefinition<S, R>): void {
    if (!tool || typeof tool.name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) {
      throw new TypeError('Invalid tool name')
    }
    const { name, execute } = tool
    if (this.has(name)) throw new Error('Tool already registered: ' + name)
    if (!(tool.parameters instanceof z.ZodObject) || typeof execute !== 'function') {
      throw new TypeError('Expected a Zod object schema and an execute function')
    }
    const description = text.parse(tool.description)
    const metadata = metadataSchema.optional().parse(tool.metadata)
    const parameters = snapshot(tool.parameters)
    this.#tools.set(name, Object.freeze({
      name, description, metadata, execute,
      get parameters() { return snapshot(parameters) },
    }))
  }

  get(name: string): RegisteredTool | undefined {
    return this.#tools.get(name)
  }

  has(name: string): boolean {
    return this.#tools.has(name)
  }

  getAll(): readonly RegisteredTool[] {
    return Array.from(this.#tools.values())
  }

  getDefinitions(): readonly ModelToolDefinition[] {
    return this.getAll().map(toModelDefinition)
  }

  // Remove only the lookup entry. Existing runs retain their original definition.
  unregister(name: string): boolean {
    return this.#tools.delete(name)
  }

  /** Only for tests or controlled initialization. */
  clear(): void {
    this.#tools.clear()
  }
}
