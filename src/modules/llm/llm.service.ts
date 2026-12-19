import { retryAfterMs } from '../agent/runtime/governance/retry-policy.js'
import { deadline } from '../agent/runtime/governance/timeout-manager.js'
import { estimateUsage } from '../agent/runtime/governance/budget-manager.js'
import type { AgentMessage } from '../agent/runtime/agent-context.js'
import type { ModelToolDefinition } from '../agent/tools/tool.types.js'
import { toOpenAIMessages, toOpenAITool } from './openai-tools.js'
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

export type ModelFailure = 'CLIENT_DISCONNECTED' | 'MODEL_TIMEOUT' | 'MODEL_REQUEST_FAILED' | 'INVALID_TOOL_CALL'
export class ModelError extends Error {
  constructor(readonly code: ModelFailure, readonly retryable = false, readonly afterMs?: number, readonly requestId?: string) { super(code) }
}

type Provider = NonNullable<ReturnType<typeof createModelClient>>
type Delta = (content: string, signal: AbortSignal) => Promise<void>

export async function complete(provider: Provider, messages: Prompt, signal: AbortSignal, onDelta?: Delta) {
  const answer = await requestCompletion(provider, messages, signal, onDelta)
  if ('calls' in answer) throw new ModelError('MODEL_REQUEST_FAILED')
  return answer
}

export function decide(provider: Provider, messages: AgentMessage[], signal: AbortSignal, tools: readonly ModelToolDefinition[], limit?: number) {
  return requestCompletion(provider, toOpenAIMessages(messages), signal, undefined, tools, limit)
}

async function requestCompletion(
  provider: NonNullable<ReturnType<typeof createModelClient>>,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  disconnected: AbortSignal,
  onDelta?: Delta,
  tools?: readonly ModelToolDefinition[],
  limit?: number,
) {
  const { client, model } = provider
  const start = performance.now()
  // Agent attempts already carry a deadline. Plain chat and SSE own theirs here.
  const timer = tools ? undefined : deadline(disconnected, config.MODEL_TIMEOUT_MS, new ModelError('MODEL_TIMEOUT'))
  const signal = timer?.signal ?? disconnected
  let content = ''
  let usage: ReturnType<typeof tokens> = null
  let finished = false
  let actualModel = model
  let requestId: string | undefined
  try {
    if (!onDelta) {
      const result = await client.chat.completions.create({
        model, messages, stream: false,
        ...(limit && { max_completion_tokens: limit }),
        ...(tools?.length ? { tools: tools.map(def => toOpenAITool(def)) } : {}),
      }, { signal })
      signal.throwIfAborted()
      requestId = result._request_id ?? result.id
      const choice = result.choices[0]
      if (limit && choice?.finish_reason === 'length') {
        return { requestId, content: choice.message.content ?? '', usage: tokens(result.usage), truncated: true,
          model: result.model || model, durationMs: Math.round(performance.now() - start) }
      }
      const calls = choice?.message?.tool_calls
      if (choice?.finish_reason === 'tool_calls' || (calls && (!Array.isArray(calls) || calls.length))) {
        if (!tools || choice?.finish_reason !== 'tool_calls' || !Array.isArray(calls) || !calls.length) {
          throw new ModelError('INVALID_TOOL_CALL')
        }
        return {
          model: result.model || model, requestId,
          content: choice.message.content ?? null,
          usage: tokens(result.usage),
          calls: calls.map(call => {
            if (call?.type !== 'function' || !call.function) throw new ModelError('INVALID_TOOL_CALL')
            return { id: call.id, name: call.function.name, arguments: call.function.arguments }
          }),
        }
      }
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
    return { content, model: actualModel, usage,
      ...(tools && requestId ? { requestId } : {}),
      ...(!usage && onDelta ? { estimatedUsage: estimateUsage(messages, content) } : {}),
      durationMs: Math.round(performance.now() - start) }
  } catch (error) {
    if (error instanceof ModelError) throw error
    if (disconnected.aborted) throw new ModelError('CLIENT_DISCONNECTED')
    if (timer?.signal.aborted || error instanceof OpenAI.APIConnectionTimeoutError) {
      throw new ModelError('MODEL_TIMEOUT')
    }
    if (error instanceof OpenAI.APIConnectionError) throw new ModelError('MODEL_REQUEST_FAILED', true)
    if (error instanceof OpenAI.APIError) {
      const transient = [408, 429, 500, 502, 503, 504].includes(error.status ?? 0)
        && !['insufficient_quota', 'billing_hard_limit_reached'].includes(error.code ?? '')
      throw new ModelError('MODEL_REQUEST_FAILED', transient, retryAfterMs(error.headers?.get('retry-after')), error.requestID ?? undefined)
    }
    throw new ModelError('MODEL_REQUEST_FAILED')
  } finally {
    timer?.close()
  }
}
