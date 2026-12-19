import assert from 'node:assert/strict'
import test from 'node:test'
import { z } from 'zod'
import { ToolRegistry } from '../src/modules/agent/tools/tool-registry.js'
import type { ToolDefinition } from '../src/modules/agent/tools/tool.types.js'

function fixture(name = 'echo') {
  const parameters = z.strictObject({ text: z.string().min(1) })
  return {
    name, description: 'Echo text', parameters,
    metadata: { category: 'test', permissions: ['internal'], version: '1' },
    execute: async ({ text }, context) => context.runId + text,
  } satisfies ToolDefinition<typeof parameters, string>
}

test('register and has do not execute a tool', () => {
  let calls = 0
  const registry = new ToolRegistry()
  registry.register({ ...fixture(), execute: async () => ++calls })
  assert.ok(registry.has('echo'))
  registry.getDefinitions()
  assert.equal(calls, 0)
})

test('duplicates never replace the first registration', () => {
  const registry = new ToolRegistry()
  const tool = fixture()
  registry.register(tool)
  assert.throws(() => registry.register(fixture()), /already registered/)
  assert.equal(registry.get('echo')?.execute, tool.execute)
})

test('lookup preserves Zod validation', () => {
  const registry = new ToolRegistry()
  registry.register(fixture())
  const tool = registry.get('echo')!
  assert.equal(tool.description, 'Echo text')
  assert.equal(tool.parameters.safeParse({ text: '' }).success, false)
  assert.deepEqual(tool.parameters.parse({ text: 'ok' }), { text: 'ok' })
})

test('missing lookup is undefined', () => {
  const registry = new ToolRegistry()
  assert.equal(registry.get('missing'), undefined)
  assert.equal(registry.has('missing'), false)
  assert.equal(registry.unregister('missing'), false)
})

test('getAll preserves insertion order and returns an independent array', () => {
  const registry = new ToolRegistry()
  registry.register(fixture('b'))
  registry.register(fixture('a'))
  const all = registry.getAll()
  assert.deepEqual(all.map(tool => tool.name), ['b', 'a'])
  Reflect.set(all, 'length', 0)
  assert.equal(registry.getAll().length, 2)
})

test('unregister and re-register leave existing references intact', () => {
  const registry = new ToolRegistry()
  const original = fixture()
  registry.register(original)
  const held = registry.get('echo')!
  assert.ok(registry.unregister('echo'))
  assert.equal(registry.get('echo'), undefined)
  registry.register(fixture())
  assert.equal(held.execute, original.execute)
  assert.notEqual(held.execute, registry.get('echo')!.execute)
})

test('controlled clear affects only the current registry', () => {
  const registry = new ToolRegistry()
  const other = new ToolRegistry()
  registry.register(fixture())
  other.register(fixture())
  registry.clear()
  assert.deepEqual(registry.getDefinitions(), [])
  assert.ok(other.has('echo'))
})

test('invalid definitions fail without partial registration', () => {
  const registry = new ToolRegistry()
  for (const bad of [
    { name: '' }, { name: '  ' }, { name: 'bad name' }, { name: 'a'.repeat(65) },
    { description: ' ' }, { description: null }, { parameters: z.string() },
    { parameters: {} }, { execute: undefined }, { metadata: { permissions: [1] } },
  ]) {
    assert.throws(() => registry.register({ ...fixture(), ...bad } as unknown as ToolDefinition))
  }
  assert.equal(registry.getAll().length, 0)
})

test('registration protects definition, metadata and root schema from mutation', () => {
  const registry = new ToolRegistry()
  const input = fixture()
  registry.register(input)
  input.description = 'changed'
  input.metadata.permissions.push('admin')
  input.parameters.shape.text = z.string()
  const tool = registry.get('echo')!
  assert.equal(tool.description, 'Echo text')
  assert.equal(Reflect.set(tool, 'execute', null), false)
  assert.equal(Reflect.set(tool.metadata!, 'category', 'new'), false)
  assert.equal(Reflect.set(tool.metadata!.permissions!, '0', 'new'), false)
  assert.deepEqual(tool.metadata?.permissions, ['internal'])
  assert.equal(Reflect.set(tool.parameters.shape, 'text', z.string()), false)
  assert.equal(tool.parameters.safeParse({ text: '' }).success, false)
})

test('model gets only data and the input schema, with no execute or metadata', () => {
  const registry = new ToolRegistry()
  registry.register({
    ...fixture(), parameters: z.object({ text: z.string().transform(s => s.length) }),
    execute: async ({ text }) => text.toFixed(),
  })
  const [definition] = registry.getDefinitions()
  assert.deepEqual(Object.keys(definition).sort(), ['description', 'name', 'parameters'])
  const json = JSON.parse(JSON.stringify(definition))
  assert.equal(json.parameters.properties.text.type, 'string')
  assert.deepEqual(json.parameters.required, ['text'])
  assert.doesNotMatch(JSON.stringify(definition), /internal|execute|permissions/)
  Reflect.set(definition.parameters, 'type', 'array')
  assert.equal(registry.getDefinitions()[0].parameters.type, 'object')
})
