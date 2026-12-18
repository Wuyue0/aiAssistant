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
