import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { userRepository } from './user.repository.js'

const registration = z.strictObject({
  username: z.string().trim().min(1).max(64),
  email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
})

const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function userService(users: ReturnType<typeof userRepository>) {
  return {
    async create(input: unknown) {
      const parsed = registration.safeParse(input)
      if (!parsed.success) throw Object.assign(new Error('Invalid username or email'), { statusCode: 400 })

      const token = randomBytes(32).toString('hex')
      const user = await users.create({ ...parsed.data, accessTokenHash: digest(token) })
      if (!user) throw Object.assign(new Error('Username or email already exists'), { statusCode: 409 })
      return { user, token }
    },
    
    async authenticate(token: string) {
      const user = await users.findIdentity(digest(token))
      return user ? { userId: user.id } : null
    },

    async get(userId: string, token?: string) {
      if (!token) throw Object.assign(new Error('Bearer token required'), { statusCode: 401 })
      if (!z.uuid().safeParse(userId).success) {
        throw Object.assign(new Error('Invalid user id'), { statusCode: 400 })
      }
      const user = await users.findOwner(userId, digest(token))
      if (!user) throw Object.assign(new Error('User not found'), { statusCode: 404 })
      return user
    },
  }
}
