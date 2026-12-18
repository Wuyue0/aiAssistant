import OpenAI from 'openai'
import { config } from '../../config/index.js'
import type { createModelClient } from './llm.client.js'

export type Prompt = { role: 'system' | 'user' | 'assistant'; content: string }[]
type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number }
const tokens = (usage?: Usage | null) => usage ? {
  promptTokens: usage.prompt_tokens,
  completionTokens: usage.completion_tokens,
  totalTokens: usage.total_tokens,
} : null

export type ModelFailure = 'CLIENT_DISCONNECTED' | 'MODEL_TIMEOUT' | 'MODEL_REQUEST_FAILED'
export class ModelError extends Error {
  constructor(readonly code: ModelFailure) { super(code) }
}

export async function complete(
  provider: NonNullable<ReturnType<typeof createModelClient>>,
  messages: Prompt,
  disconnected: AbortSignal,
  onDelta?: (content: string, signal: AbortSignal) => Promise<void>,
) {
  const { client, model } = provider
  const start = performance.now()
  const deadline = AbortSignal.timeout(config.MODEL_TIMEOUT_MS)
  const signal = AbortSignal.any([disconnected, deadline])
  let content = ''
  let usage: ReturnType<typeof tokens> = null
  let finished = false
  let actualModel = model
  try {
    if (!onDelta) {
      const result = await client.chat.completions.create({ model, messages, stream: false }, { signal })
      const choice = result.choices[0]
      content = choice?.message.content ?? ''
      finished = choice?.finish_reason === 'stop'
      actualModel = result.model || model
      usage = tokens(result.usage)
    } else {
      const stream = await client.chat.completions.create({
        model, messages, stream: true, stream_options: config.OPENAI_STREAM_USAGE ? { include_usage: true } : undefined,
      }, { signal })
      for await (const part of stream) {
        signal.throwIfAborted()
        actualModel = part.model || actualModel
        if (part.usage) usage = tokens(part.usage)
        const choice = part.choices[0]
        if (choice?.finish_reason === 'stop') finished = true
        const text = choice?.delta?.content
        if (text) {
          content += text
          await onDelta(text, signal)
        }
      }
    }
    signal.throwIfAborted()
    if (!finished || !content.trim()) throw new Error('Incomplete response')
    return { content, model: actualModel, usage, durationMs: Math.round(performance.now() - start) }
  } catch (error) {
    if (disconnected.aborted) throw new ModelError('CLIENT_DISCONNECTED')
    if (deadline.aborted || error instanceof OpenAI.APIConnectionTimeoutError) {
      throw new ModelError('MODEL_TIMEOUT')
    }
    throw new ModelError('MODEL_REQUEST_FAILED')
  }
}
