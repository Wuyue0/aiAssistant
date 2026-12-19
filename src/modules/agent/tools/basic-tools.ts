import { z } from 'zod'
import { ToolRegistry } from './tool-registry.js'

// Only side-effect-free tools are enabled on the demonstration endpoint.
export function basicTools() {
  const registry = new ToolRegistry()
  const parameters = z.strictObject({ a: z.number(), b: z.number() })
  registry.register({
    name: 'add_numbers', description: '计算两个数字的和', parameters,
    metadata: { executionType: 'READ', parallelSafe: true },
    execute: async ({ a, b }) => a + b,
  })
  registry.register({
    name: 'multiply_numbers', description: '计算两个数字的乘积', parameters,
    metadata: { executionType: 'READ', parallelSafe: true },
    execute: async ({ a, b }) => a * b,
  })
  return registry
}
