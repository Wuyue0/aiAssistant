import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import type { ChatCompletionFunctionTool } from 'openai/resources/chat/completions'
import { ToolRegistry } from '../src/modules/agent/tools/tool-registry.js'
import { ToolExecutor } from '../src/modules/agent/tools/tool-executor.js'
import { ToolSchemaError, toInputSchema } from '../src/modules/agent/tools/tool.schema.js'
import { toOpenAITool } from '../src/modules/llm/openai-tools.js'

function register(schema: z.ZodObject) {
  const registry = new ToolRegistry()
  registry.register({
    name: 'sample', description: 'Sample tool', parameters: schema,
    metadata: { permissions: ['private'] }, execute: async args => args,
  })
  return registry
}

function project(schema: z.ZodObject) {
  return register(schema).getDefinitions()[0]
}

test('required fields, descriptions, ranges, boolean and enum', () => {
  const schema = z.strictObject({
    title: z.string().min(2).max(20).describe('Display title'),
    score: z.number().min(0).max(100),
    enabled: z.boolean(),
    mode: z.enum(['a', 'b']),
  }).describe('Sample input')
  const json = project(schema).parameters
  assert.equal(json.description, 'Sample input')
  assert.deepEqual(json.required, ['title', 'score', 'enabled', 'mode'])
  assert.deepEqual(json.properties?.title, {
    type: 'string', minLength: 2, maxLength: 20, description: 'Display title',
  })
  assert.deepEqual(json.properties?.score, { type: 'number', minimum: 0, maximum: 100 })
  assert.deepEqual(json.properties?.enabled, { type: 'boolean' })
  assert.deepEqual(json.properties?.mode, { type: 'string', enum: ['a', 'b'] })
  assert.equal(json.additionalProperties, false)
})

test('optional/default can be omitted; nullable is required', () => {
  const schema = z.strictObject({
    note: z.string().optional(), page: z.number().default(1), name: z.string().nullable(),
  })
  const definition = project(schema)
  const json = definition.parameters
  assert.deepEqual(json.required, ['name'])
  assert.deepEqual(json.properties?.page, { type: 'number', default: 1 })
  assert.deepEqual(json.properties?.name, { type: ['string', 'null'] })
  assert.deepEqual(schema.parse({ name: null }), { name: null, page: 1 })
  assert.equal(schema.safeParse({}).success, false)
  assert.equal(toOpenAITool(definition).function.strict, false)
  assert.throws(() => toOpenAITool(definition, { strict: true }), /optional/)
})

test('nested strict objects and array constraints survive conversion', () => {
  const def = project(z.strictObject({
    rows: z.array(z.strictObject({ id: z.string() })).min(1).max(4),
  }))
  assert.deepEqual(def.parameters.properties?.rows, {
    type: 'array', minItems: 1, maxItems: 4,
    items: { type: 'object', additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'] },
  })
  assert.ok(toOpenAITool(def, { strict: true }).function.strict)
})

test('union branches retain their own constraints', () => {
  const def = project(z.strictObject({
    value: z.union([z.number().max(5), z.number().min(10)]),
  }))
  assert.deepEqual(def.parameters.properties?.value, {
    anyOf: [{ type: 'number', maximum: 5 }, { type: 'number', minimum: 10 }],
  })
  assert.ok(toOpenAITool(def, { strict: true }).function.strict)
})

test('provider adapter emits Chat Completions function shape without mutating definition', () => {
  const def = project(z.strictObject({ name: z.string().nullable() }))
  const tool: ChatCompletionFunctionTool = toOpenAITool(def, { strict: true })
  assert.deepEqual(tool, { type: 'function', function: {
    name: 'sample', description: 'Sample tool', strict: true,
    parameters: { type: 'object', properties: { name: { type: ['string', 'null'] } },
      required: ['name'], additionalProperties: false },
  } })
  assert.ok(def.parameters.$schema)
})

test('no automatic closing of ordinary or loose objects; strict recurses', () => {
  for (const object of [z.object({ a: z.string() }), z.looseObject({ a: z.string() })]) {
    const def = project(object)
    assert.notEqual(def.parameters.additionalProperties, false)
    assert.equal(object.safeParse({ a: 'ok', extra: 1 }).success, true)
    assert.throws(() => toOpenAITool(def, { strict: true }), /strictObject/)
    const nested = project(z.strictObject({ rows: z.array(object) }))
    assert.throws(() => toOpenAITool(nested, { strict: true }), /rows.items/)
  }
})

test('strict rejects default, optional nested properties and unsupported keywords', () => {
  for (const field of [z.string().optional(), z.number().default(1), z.string().min(2)]) {
    const def = project(z.strictObject({ nested: z.strictObject({ field }) }))
    assert.throws(() => toOpenAITool(def, { strict: true }), ToolSchemaError)
    assert.equal(toOpenAITool(def).function.strict, false)
  }
})

test('runtime-only checks fail with tool name, nested path and reason', () => {
  for (const [field, reason] of [
    [z.string().transform(s => s.length), /transform/],
    [z.number().refine(n => n % 2 === 0), /refine/],
    [z.string().superRefine(() => {}), /superRefine/],
    [z.string().trim(), /normalization/],
    [z.coerce.number(), /coercion/],
    [z.date(), /Date/],
  ] as const) {
    assert.throws(() => project(z.object({ rows: z.array(z.object({ field })) })), error => {
      assert.ok(error instanceof ToolSchemaError)
      assert.match(error.message, /sample.*rows.*items.*field/)
      assert.match(error.message, reason)
      return true
    })
  }
  assert.throws(() => project(z.object({}).refine(() => false)), /refine/)
})

test('schema size guards apply only to opt-in strict mode', () => {
  const items = Array.from({ length: 1001 }, (_, i) => String(i))
  const def = project(z.strictObject({ item: z.enum(items) }))
  assert.throws(() => toOpenAITool(def, { strict: true }), /size limit/)
  assert.equal(toOpenAITool(def).function.strict, false)
})

const context = { userId: 'u', conversationId: 'c', runId: 'r', signal: new AbortController().signal }

test('real executor enforces original async refinement and transform even after export fails', async () => {
  const registry = new ToolRegistry()
  let calls = 0
  registry.register({
    name: 'local', description: 'Local validation',
    parameters: z.strictObject({
      input: z.string().refine(async s => s === 'valid').transform(s => s.length),
    }),
    execute: async ({ input }) => { calls++; return input.toFixed() },
  })
  assert.throws(() => registry.getDefinitions(), ToolSchemaError)
  const executor = new ToolExecutor(registry, { logError: () => {} })
  const invalid = await executor.execute('local', { input: 'bad' }, context)
  assert.equal(invalid.error?.code, 'INVALID_ARGUMENTS')
  assert.equal(calls, 0)
  const result = await executor.execute('local', { input: 'valid' }, context)
  assert.equal(result.data, '5')
  assert.equal(calls, 1)
})

test('exported schema and executor share the same strict object and default', async () => {
  const schema = z.strictObject({ count: z.int().min(1).default(2) })
  const registry = register(schema)
  assert.deepEqual(registry.getDefinitions()[0].parameters, toInputSchema(schema, 'sample'))
  const executor = new ToolExecutor(registry, { logError: () => {} })
  const ctx = { ...context, permissions: ['private'] }
  assert.deepEqual((await executor.execute('sample', {}, ctx)).data, { count: 2 })
  for (const args of [{ count: 0 }, { extra: true }, { count: null }]) {
    assert.equal((await executor.execute('sample', args, ctx)).error?.code, 'INVALID_ARGUMENTS')
  }
})

test('metadata cannot override validation constraints or expose arbitrary fields', () => {
  assert.throws(() => project(z.object({ value: z.string().meta({ minLength: 50 }) })), /metadata/)
  assert.throws(() => project(z.object({}).meta({ privateField: true })), /metadata/)
})

test('Unicode string bounds count code points in Zod 4.6.7', async () => {
  const registry = register(z.strictObject({ text: z.string().max(1) }))
  const [def] = registry.getDefinitions()
  assert.deepEqual(def.parameters.properties?.text, { type: 'string', maxLength: 1 })
  const executor = new ToolExecutor(registry, { logError: () => {} })
  const ctx = { ...context, permissions: ['private'] }
  const emoji = String.fromCodePoint(0x1f600)
  assert.equal((await executor.execute('sample', { text: emoji }, ctx)).success, true)
  assert.equal((await executor.execute('sample', { text: emoji.repeat(2) }, ctx)).error?.code, 'INVALID_ARGUMENTS')
})
