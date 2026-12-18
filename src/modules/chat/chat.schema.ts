import { z } from 'zod'

export const chatSchema = z.strictObject({
  conversationId: z.uuid().optional(),
  message: z.string().trim().min(1).max(12000).refine(value => !value.includes('\0')),
})
