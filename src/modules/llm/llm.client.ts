import OpenAI from 'openai'
import { config } from '../../config/index.js'

export function createModelClient() {
  const { OPENAI_API_KEY: apiKey, OPENAI_BASE_URL, OPENAI_MODEL: model } = config
  if (!apiKey || !model) return null
  const client = new OpenAI({
    apiKey,
    baseURL: OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    timeout: config.MODEL_TIMEOUT_MS,
    maxRetries: 0,
    logLevel: 'off',
  })
  return { client, model }
}
