import { setTimeout as sleep } from 'node:timers/promises'
import { AgentError } from '../agent-state.js'
import { deadline, waitFor } from './timeout-manager.js'

export interface RetryPolicy {
  maxRetries?: number
  baseMs?: number
  maxWaitMs?: number
  modelTimeoutMs?: number
}

export function retryAfterMs(value?: string | null) {
  if (!value) return undefined
  if (/^\d+(\.\d+)?$/.test(value.trim())) return Math.ceil(Number(value) * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

export function retryDelay(attempt: number, policy: RetryPolicy, after = 0) {
  const cap = policy.maxWaitMs ?? 5000
  // Respect the provider's minimum. Never retry earlier to fit the local ceiling.
  if (after > cap) return null
  const window = Math.min(cap, (policy.baseMs ?? 250) * 2 ** attempt)
  return Math.max(after, Math.floor(Math.random() * (window + 1)))
}

export async function requestModel<T>(
  parent: AbortSignal, policy: RetryPolicy, invoke: (signal: AbortSignal) => Promise<T>,
  audit?: { start(): Promise<void>; fail(error: AgentError): Promise<void> },
) {
  for (let attempt = 0; ; attempt++) {
    parent.throwIfAborted()
    if (audit) await audit.start()
    parent.throwIfAborted()
    const timeout = new AgentError('LLM_TIMEOUT')
    const timer = deadline(parent, policy.modelTimeoutMs ?? 60000, timeout)
    let delay: number | null
    try {
      const response = await waitFor(invoke(timer.signal), timer.signal)
      timer.check()
      return response
    } catch (cause) {
      const error = parent.aborted ? (parent.reason instanceof AgentError ? parent.reason : new AgentError('AGENT_CANCELLED'))
        : timer.signal.aborted ? timeout : cause instanceof AgentError ? cause : new AgentError('LLM_REQUEST_FAILED')
      if (audit) await audit.fail(error)
      parent.throwIfAborted()
      if (error.code !== 'LLM_REQUEST_FAILED' || !error.retryable || attempt >= (policy.maxRetries ?? 2)) throw error
      delay = retryDelay(attempt, policy, error.retryAfterMs)
      if (delay === null) throw error
    } finally {
      timer.close()
    }
    await sleep(delay, undefined, { signal: parent })
  }
}
