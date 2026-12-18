import { loadEnv } from './env.js'

const env = loadEnv()
console.log(env)
const defaultLevels = { development: 'debug', test: 'silent', production: 'info' } as const

export const config = Object.freeze({
  ...env,
  LOG_LEVEL: env.LOG_LEVEL ?? defaultLevels[env.NODE_ENV],
})
