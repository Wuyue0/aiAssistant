import type { Database } from '../../database/prisma.js'
import { Prisma } from '../../generated/prisma/client.js'

const select = { id: true, username: true, email: true, createdAt: true, updatedAt: true } as const

export function userRepository(db: Database) {
  return {
    async create(data: { username: string; email: string; accessTokenHash: string }) {
      try {
        return await db.user.create({ data, select })
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          return null
        }
        throw error
      }
    },
    findIdentity(accessTokenHash: string) {
      return db.user.findFirst({ where: { accessTokenHash }, select: { id: true } })
    },
    findOwner(userId: string, accessTokenHash: string) {
      return db.user.findUnique({ where: { id: userId, accessTokenHash }, select })
    },
  }
}
