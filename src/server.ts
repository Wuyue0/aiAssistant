import { buildApp } from './app.js'
import { config } from './config/index.js'

const app = buildApp()

try {
  await app.listen({ host: config.HOST, port: config.PORT })
} catch (err) {
  app.log.error(err)
  process.exitCode = 1
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void app.close())
}
