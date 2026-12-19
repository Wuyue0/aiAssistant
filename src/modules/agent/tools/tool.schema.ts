import { z } from 'zod'
import type { ModelToolDefinition, ToolDefinition } from './tool.types.js'

export class ToolSchemaError extends Error {
  constructor(tool: string, path: string, reason: string) {
    super(`Tool "${tool}" at ${path}: ${reason}`)
    this.name = 'ToolSchemaError'
  }
}

// Zod 4 input mode can silently omit executable checks. Keep version-specific
// inspection here, outside both the registry and the actual execution path.
export function toInputSchema(schema: z.ZodObject, name: string): ModelToolDefinition['parameters'] {
  const unsupported = (path: (string | number)[], reason: string): never => {
    throw new ToolSchemaError(name, ['parameters', ...path].join('.'), reason)
  }
  try {
    return z.toJSONSchema(schema, {
      io: 'input',
      target: 'draft-7',
      cycles: 'throw',
      unrepresentable: ({ path, message }) => unsupported(path, message),
      override({ zodSchema, path }) {
        // Metadata is copied into the JSON by Zod. It must not inject constraints or private data.
        const meta = z.globalRegistry.get(zodSchema)
        if (meta && Object.keys(meta).some(key => key !== 'title' && key !== 'description')) {
          unsupported(path, 'only title and description metadata can be exported')
        }
        const def = zodSchema._zod.def
        if (def.type === 'pipe' || def.type === 'transform') {
          unsupported(path, 'transform/pipe cannot be represented in JSON Schema')
        }
        if ('coerce' in def && def.coerce) unsupported(path, 'coercion is runtime-only')
        if (['catch', 'prefault', 'custom', 'success'].includes(def.type)) unsupported(path, def.type)
        for (const check of def.checks ?? []) {
          const rule = check._zod.def
          if (rule.check === 'custom') unsupported(path, 'refine/superRefine is runtime-only')
          if (rule.check === 'overwrite') unsupported(path, 'overwrite/normalization is runtime-only')
          if ('pattern' in rule && rule.pattern instanceof RegExp && rule.pattern.flags) {
            unsupported(path, 'regular expression flags cannot be exported')
          }
        }
      },
    })
  } catch (error) {
    if (error instanceof ToolSchemaError) throw error
    throw new ToolSchemaError(name, 'parameters', 'Zod could not export this input schema')
  }
}

export function toModelDefinition(
  { name, description, parameters }: Pick<ToolDefinition, 'name' | 'description' | 'parameters'>,
): ModelToolDefinition {
  return { name, description, parameters: toInputSchema(parameters, name) }
}
