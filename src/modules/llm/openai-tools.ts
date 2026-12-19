import type { AgentMessage } from '../agent/runtime/agent-context.js'
import type { ChatCompletionFunctionTool, ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { ToolSchemaError } from '../agent/tools/tool.schema.js'
import type { ModelToolDefinition } from '../agent/tools/tool.types.js'

type Schema = ModelToolDefinition['parameters']

// Conservative opt-in subset for Chat Completions. Never change optional into
// required or silently discard validation keywords to enable strict mode.
const keywords = new Set([
  'type', 'description', 'title', 'properties', 'required', 'additionalProperties',
  'items', 'enum', 'anyOf', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'minItems', 'maxItems', 'pattern',
])

function assertStrict(name: string, root: Schema) {
  let properties = 0
  let enumCount = 0
  let chars = 0
  function visit(node: Schema | boolean, path: string, depth: number) {
    const fail = (reason: string): never => { throw new ToolSchemaError(name, path, 'strict: ' + reason) }
    if (typeof node === 'boolean') return fail('boolean schemas are unsupported')
    if (depth > 10) fail('nesting limit exceeded')
    for (const key of Object.keys(node)) {
      if (!keywords.has(key)) fail('unsupported keyword ' + key)
    }
    if (node.anyOf) {
      node.anyOf.forEach((branch, i) => visit(branch, path + '.anyOf.' + i, depth))
      return
    }
    const types = Array.isArray(node.type) ? node.type : [node.type]
    if (!node.type || (types.length > 1 && (types.length !== 2 || !types.includes('null')))) {
      fail('expected a concrete type or a nullable type')
    }
    if (node.enum) {
      const length = node.enum.reduce<number>((sum, value) => sum + String(value).length, 0)
      chars += length
      enumCount += node.enum.length
      if (node.enum.length > 250 && length > 15000) fail('enum string budget exceeded')
    }
    if (types.includes('object')) {
      if (node.additionalProperties !== false) fail('use z.strictObject at every object level')
      const entries = Object.entries(node.properties ?? {})
      const required = new Set(node.required)
      for (const [field, child] of entries) {
        if (!required.has(field)) fail('optional/default field: ' + field)
        properties++
        chars += field.length
        visit(child, path + '.' + field, depth + 1)
      }
    }
    if (types.includes('array')) {
      if (!node.items || Array.isArray(node.items)) return fail('expected one items schema')
      visit(node.items, path + '.items', depth + 1)
    }
    if (properties > 5000 || enumCount > 1000 || chars > 120000) fail('schema size limit exceeded')
  }
  if (root.type !== 'object' || root.anyOf) throw new ToolSchemaError(name, 'parameters', 'expected root object')
  visit(root, 'parameters', 1)
}

export function toOpenAITool(
  definition: ModelToolDefinition,
  { strict = false }: { strict?: boolean } = {},
): ChatCompletionFunctionTool {
  const { name, description } = definition
  const { $schema: _dialect, ...parameters } = structuredClone(definition.parameters)
  if (strict) assertStrict(name, parameters)
  return { type: 'function', function: { name, description, parameters, strict } }
}

export function toOpenAIMessages(messages: AgentMessage[]): ChatCompletionMessageParam[] {
  return messages.map((message): ChatCompletionMessageParam => {
    if (message.role === 'tool') {
      return { role: 'tool', tool_call_id: message.callId, content: message.content }
    }
    if ('calls' in message) {
      return {
        role: 'assistant', content: message.content,
        tool_calls: message.calls.map(({ id, name, arguments: args }) => ({
          id, type: 'function', function: { name, arguments: args },
        })),
      }
    }
    return { role: message.role, content: message.content }
  })
}
