import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '../generated/prisma/client.js'
import { config } from '../config/index.js'

export function createDatabase() {
  if (!config.DATABASE_URL) throw new Error('DATABASE_URL is required')
  const adapter = new PrismaPg({
    connectionString: config.DATABASE_URL,
    connectionTimeoutMillis: 3000,
    query_timeout: 5000,
  })
  return new PrismaClient({ adapter })
}

export type Database = ReturnType<typeof createDatabase>

export async function databaseReady(db: Database) {
  try {
    await db.$queryRaw`SELECT 1`
    return true
  } catch {
    return false
  }
}
