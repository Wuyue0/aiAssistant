import type { z } from 'zod'
import type { chatSchema } from './chat.schema.js'
import type { complete } from '../llm/llm.service.js'

export type ChatInput = z.infer<typeof chatSchema>
export type Answer = Awaited<ReturnType<typeof complete>>
export type Identity = { userId: string }
export type ChatEvents = {
  start: (conversationId: string) => Promise<void>
  delta: (content: string, signal: AbortSignal) => Promise<void>
}

const errors = {
  RUN_NOT_FOUND: [404, '任务不存在'],
  RUN_NOT_AVAILABLE: [409, '运行中或已结束，无法认领'],
  NEEDS_REVIEW: [409, '执行状态需要人工核对'],
  LLM_REQUEST_FAILED: [502, '模型请求失败'],
  LLM_TIMEOUT: [504, '模型调用超时'],
  LOOP_DETECTED: [422, '工具调用重复或连续失败'],
  BUDGET_EXCEEDED: [422, '运行预算已耗尽'],
  AGENT_CANCELLED: [499, '任务已取消'],
  AGENT_RUN_TIMEOUT: [504, 'Agent 运行超时'],
  AGENT_EXECUTION_FAILED: [500, '任务执行失败'],
  MAX_STEPS_EXCEEDED: [422, '模型决策步数达到上限'],
  INVALID_TOOL_CALL: [502, '工具调用格式或关联无效'],
  TOOL_NOT_FOUND: [422, '工具不存在'],
  TOOL_TIMEOUT: [504, '工具执行超时'],
  TOOL_EXECUTION_FAILED: [502, '工具执行失败'],
  TOOL_CANCELLED: [409, '工具调用已取消'],
  MODEL_REQUEST_FAILED: [502, '模型调用失败'],
  MODEL_NOT_CONFIGURED: [503, '模型尚未配置'],
  MODEL_TIMEOUT: [504, '模型请求超时'],
  CLIENT_DISCONNECTED: [499, '客户端已断开'],
  INVALID_ARGUMENTS: [400, '请求参数无效'],
  CONVERSATION_NOT_FOUND: [404, '会话不存在'],
  CONVERSATION_BUSY: [409, '会话中已有进行中的请求'],
  PERMISSION_DENIED: [403, '无权访问'],
  DATABASE_ERROR: [503, '数据库操作失败'],
} as const

export class ChatError extends Error {
  constructor(readonly code: keyof typeof errors) { super(errors[code][1]) }
  get statusCode() { return errors[this.code][0] }
  get body() { return { code: this.code, message: this.message } }
}
