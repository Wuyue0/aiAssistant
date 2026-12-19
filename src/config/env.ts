import dotenv from 'dotenv'
import { z } from 'zod'

const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(value => value === '' ? undefined : value, schema.optional())

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().trim().min(1).default('127.0.0.1'),
  PORT: z.string().regex(/^[0-9]+$/).transform(Number)
    .pipe(z.int().min(1).max(65535)).default(3000),
  LOG_LEVEL: optional(z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'])),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: optional(z.url({ protocol: /^rediss?$/ })),
  OPENAI_STREAM_USAGE: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
  AGENT_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  AGENT_RUN_TIMEOUT_MS: z.coerce.number().int().min(1).max(3600000).default(120000),
  AGENT_MAX_RETRIES: z.coerce.number().int().min(0).max(8).default(2),
  AGENT_RETRY_BASE_MS: z.coerce.number().int().min(1).max(60000).default(250),
  AGENT_RETRY_MAX_WAIT_MS: z.coerce.number().int().min(1).max(60000).default(5000),
  AGENT_MAX_MODEL_CALLS: z.coerce.number().int().min(1).max(500).default(16),
  AGENT_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(1000).default(32),
  AGENT_MAX_INPUT_TOKENS: z.coerce.number().int().min(1).max(100000000).default(100000),
  AGENT_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(1).max(100000000).default(32000),
  AGENT_MAX_TOTAL_TOKENS: z.coerce.number().int().min(1).max(100000000).default(128000),
  AGENT_MAX_REPEATED_CALLS: z.coerce.number().int().min(1).max(100000000).default(3),
  AGENT_MAX_CONSECUTIVE_FAILURES: z.coerce.number().int().min(1).max(100000000).default(5),
  AGENT_TOOL_TIMEOUT_MS: z.coerce.number().int().min(1).max(3600000).default(10000),
  AGENT_MAX_COST_USD: optional(z.coerce.number().positive()),
  AGENT_INPUT_USD_PER_MILLION: optional(z.coerce.number().positive()),
  AGENT_OUTPUT_USD_PER_MILLION: optional(z.coerce.number().positive()),
  AGENT_MAX_STEPS: z.coerce.number().int().min(1).max(100).default(8),
  MODEL_TIMEOUT_MS: z.coerce.number().int().min(100).max(600000).default(60000),
  OPENAI_API_KEY: optional(z.string().trim().min(1)),
  OPENAI_BASE_URL: optional(z.url({ protocol: /^https?$/ }).refine(value => {
    if (!URL.canParse(value)) return false
    const url = new URL(value)
    return !url.username && !url.password && !url.search && !url.hash
  })),
  OPENAI_MODEL: optional(z.string().trim().min(1)),
})

export function loadEnv() {
  const { error } = dotenv.config({ quiet: true })
  if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
    throw new Error('Unable to read .env')
  }

  const result = schema.safeParse(process.env)
  if (!result.success) {
    // Never include raw environment values in startup errors.
    const fields = result.error.issues.map(issue => issue.path.join('.'))
    throw new Error('Invalid environment variables: ' + [...new Set(fields)].join(', '))
  }
  const { AGENT_MAX_COST_USD, AGENT_INPUT_USD_PER_MILLION, AGENT_OUTPUT_USD_PER_MILLION } = result.data
  if (AGENT_MAX_COST_USD && (!AGENT_INPUT_USD_PER_MILLION || !AGENT_OUTPUT_USD_PER_MILLION)) {
    throw new Error('AGENT_MAX_COST_USD requires AGENT_INPUT_USD_PER_MILLION and AGENT_OUTPUT_USD_PER_MILLION')
  }
  return result.data
}
