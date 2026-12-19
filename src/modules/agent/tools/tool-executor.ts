import { randomUUID } from 'node:crypto'
import type { AgentContext } from '../runtime/agent-context.js'
import type { ToolRegistry } from './tool-registry.js'
import type {
  ToolErrorCode, ToolExecutionResult, ToolExecutor as ExecutorContract, ToolPermissionCheck,
} from './tool.types.js'

const messages: Record<ToolErrorCode, string> = {
  TOOL_NOT_FOUND: '工具不存在',
  INVALID_ARGUMENTS: '工具参数无效',
  PERMISSION_DENIED: '无权执行该工具',
  TOOL_TIMEOUT: '等待工具执行超时，操作结果未确认',
  TOOL_CANCELLED: '调用方已取消，操作结果未确认',
  TOOL_EXECUTION_FAILED: '工具执行失败',
}

interface Options {
  defaultTimeoutMs?: number
  /** Optional extra policy. Cannot override missing required permissions. */
  checkPermission?: ToolPermissionCheck
  logError?: (event: { executionId: string; code: ToolErrorCode; duration: number }) => void
}

export class ToolExecutor implements ExecutorContract {
  private readonly timeoutMs: number

  constructor(private readonly registry: Pick<ToolRegistry, 'get'>, private readonly options: Options = {}) {
    this.timeoutMs = options.defaultTimeoutMs ?? 10_000
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1 || this.timeoutMs > 2_147_483_647) {
      throw new RangeError('Invalid defaultTimeoutMs')
    }
  }

  async execute(toolName: string, raw: unknown, context: AgentContext): Promise<ToolExecutionResult> {
    const start = performance.now()
    const executionId = randomUUID()
    const stats = () => ({ executionId, toolName, duration: Math.round(performance.now() - start) })
    const fail = (code: ToolErrorCode): ToolExecutionResult => {
      const info = stats()
      const log = this.options.logError ?? console.warn
      try {
        log({ executionId, code, duration: info.duration })
      } catch {
        // A broken logger must not change the execution result.
      }
      return {
        ...info, success: false, data: null,
        error: { code, message: messages[code], recoverable: code === 'INVALID_ARGUMENTS' || code === 'TOOL_NOT_FOUND' },
      }
    }

    const tool = this.registry.get(toolName)
    if (!tool) return fail('TOOL_NOT_FOUND')
    const parent = context.signal
    if (parent.aborted) return fail('TOOL_CANCELLED')

    const controller = new AbortController()
    const { signal } = controller
    const timeout = tool.metadata?.timeoutMs ?? this.timeoutMs
    const deadline = start + timeout
    const cancel = () => controller.abort('TOOL_CANCELLED')
    const expire = () => controller.abort('TOOL_TIMEOUT')
    const timer = setTimeout(expire, timeout)
    parent.addEventListener('abort', cancel, { once: true })

    const trusted: AgentContext = Object.freeze({
      ...context, signal, permissions: Object.freeze([...(context.permissions ?? [])]),
    })
    // Synchronous work can delay timers. Check before crossing each side-effect boundary.
    const checkpoint = () => {
      if (performance.now() >= deadline) expire()
      signal.throwIfAborted()
    }

    const perform = async (): Promise<ToolExecutionResult> => {
      let input: unknown = raw
      if (typeof raw === 'string') {
        try { input = JSON.parse(raw) } catch { return fail('INVALID_ARGUMENTS') }
      }
      const parsed = await tool.parameters.safeParseAsync(input)
      checkpoint()
      if (!parsed.success) return fail('INVALID_ARGUMENTS')

      const required = tool.metadata?.permissions ?? []
      if (!required.every(p => trusted.permissions?.includes(p))) return fail('PERMISSION_DENIED')
      if (this.options.checkPermission) {
        const allowed = await this.options.checkPermission(trusted, tool)
        checkpoint()
        if (allowed !== true) return fail('PERMISSION_DENIED')
      }

      checkpoint()
      const data = await tool.execute(parsed.data, trusted)
      checkpoint()
      return { ...stats(), success: true, data: data ?? null, error: null }
    }

    // Bound caller wait even when a tool ignores signal. Only the tool can stop its own I/O.
    let stop!: () => void
    const stopped = new Promise<never>((_, reject) => {
      stop = () => reject(signal.reason)
      signal.addEventListener('abort', stop, { once: true })
    })
    try {
      return await Promise.race([perform(), stopped])
    } catch {
      if (signal.aborted) return fail(signal.reason === 'TOOL_TIMEOUT' ? 'TOOL_TIMEOUT' : 'TOOL_CANCELLED')
      return fail('TOOL_EXECUTION_FAILED')
    } finally {
      clearTimeout(timer)
      parent.removeEventListener('abort', cancel)
      signal.removeEventListener('abort', stop)
    }
  }
}
