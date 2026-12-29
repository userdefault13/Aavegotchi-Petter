import 'dotenv/config'
import { createServer } from 'node:http'
import { createApp, createRouter, eventHandler, setResponseStatus, toNodeListener } from 'h3'
import { getHealth } from './routes/health.js'
import { getBotStatus } from './routes/bot/status.js'
import { postBotStart } from './routes/bot/start.js'
import { postBotStop } from './routes/bot/stop.js'
import { postBotRun } from './routes/bot/run.js'
import { postBotTrigger } from './routes/bot/trigger.js'
import { getBotLogs } from './routes/bot/logs.js'
import { getBotConfig } from './routes/bot/config.js'
import { getBotFrequency, postBotFrequency } from './routes/bot/frequency.js'
import { getDelegationOwners } from './routes/delegation/owners.js'
import { getDelegationRegistered } from './routes/delegation/registered.js'
import { postDelegationRegister } from './routes/delegation/register.js'
import { postDelegationUnregister } from './routes/delegation/unregister.js'
import { postDelegationClearAll } from './routes/delegation/clear-all.js'
import { getDelegatedOwnersRoute } from './routes/delegation/delegated-owners.js'
import { getTransactionsIndex } from './routes/transactions/index.js'
import { postTransactionsClear } from './routes/transactions/clear.js'
import { getTransactionByHash } from './routes/transactions/byHash.js'
import { postTransactionsBackfillGas } from './routes/transactions/backfill-gas.js'
import { getErrorsIndex } from './routes/errors/index.js'
import { postErrorsClear } from './routes/errors/clear.js'
import { getPetterBalance } from './routes/petter-balance.js'
import { getStats } from './routes/stats.js'
import { getHealthApi } from './routes/health-api.js'
import { startCron } from './cron.js'
import { initStore } from './lib/redis.js'
import { stopCron } from './cron.js'
import { getStore } from './lib/store.js'
import { isRunInProgress } from './lib/lock.js'
import { setShuttingDown } from './lib/pet.js'
import { logger } from './lib/logger.js'
import { shortError } from './lib/rpc.js'

const app = createApp()
const router = createRouter()

// Root - API info (no auth)
router.get('/', eventHandler(() => ({
  name: 'Aavegotchi Petter API',
  health: '/health',
  api: '/api/*',
})))

// Health (no auth)
router.get('/health', eventHandler((event) => getHealth(event)))

// Bot
router.get('/api/bot/status', eventHandler(handleError(getBotStatus)))
router.post('/api/bot/start', eventHandler(handleError(postBotStart)))
router.post('/api/bot/stop', eventHandler(handleError(postBotStop)))
router.post('/api/bot/run', eventHandler(handleError(postBotRun)))
router.post('/api/bot/trigger', eventHandler(handleError(postBotTrigger)))
router.get('/api/bot/logs', eventHandler(handleError(getBotLogs)))
router.get('/api/bot/config', eventHandler(handleError(getBotConfig)))
router.get('/api/bot/frequency', eventHandler(handleError(getBotFrequency)))
router.post('/api/bot/frequency', eventHandler(handleError(postBotFrequency)))

// Delegation
router.get('/api/delegation/owners', eventHandler(handleError(getDelegationOwners)))
router.get('/api/delegation/registered', eventHandler(handleError(getDelegationRegistered)))
router.post('/api/delegation/register', eventHandler(handleError(postDelegationRegister)))
router.post('/api/delegation/unregister', eventHandler(handleError(postDelegationUnregister)))
router.post('/api/delegation/clear-all', eventHandler(handleError(postDelegationClearAll)))
router.get('/api/delegated-owners', eventHandler(handleError(getDelegatedOwnersRoute)))

// Transactions
router.get('/api/transactions', eventHandler(handleError(getTransactionsIndex)))
router.post('/api/transactions/clear', eventHandler(handleError(postTransactionsClear)))
router.get('/api/transactions/:hash', eventHandler(handleError(getTransactionByHash)))
router.post('/api/transactions/backfill-gas', eventHandler(handleError(postTransactionsBackfillGas)))

// Errors
router.get('/api/errors', eventHandler(handleError(getErrorsIndex)))
router.post('/api/errors/clear', eventHandler(handleError(postErrorsClear)))

// Petter balance
router.get('/api/petter-balance', eventHandler(handleError(getPetterBalance)))

// Stats & health (dashboard)
router.get('/api/stats', eventHandler(handleError(getStats)))
router.get('/api/health', eventHandler(handleError(getHealthApi)))

function handleError<T>(handler: (e: T) => Promise<unknown>) {
  return async (event: T) => {
    try {
      return await handler(event)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg === 'Unauthorized') {
        setResponseStatus(event as Parameters<typeof setResponseStatus>[0], 401)
        return { error: 'Unauthorized' }
      }
      if (msg.includes('Missing') || msg.includes('Invalid') || msg.includes('must be')) {
        setResponseStatus(event as Parameters<typeof setResponseStatus>[0], 400)
        return { error: msg }
      }
      if (msg === 'Transaction not found') {
        setResponseStatus(event as Parameters<typeof setResponseStatus>[0], 404)
        return { error: msg }
      }
      console.error('[petter]', err)
      setResponseStatus(event as Parameters<typeof setResponseStatus>[0], 500)
      return { error: msg }
    }
  }
}

app.use(router)

const port = parseInt(process.env.PORT || '3002', 10)

try {
  await initStore()
  await getStore().update((d) => {
    d.health.startedAt = Date.now()
  })
  logger.info('store.ready', 'Local store ready', { kind: getStore().kind, path: getStore().location() })
} catch (err) {
  // Keep serving /health (which reports the store problem) and keep retrying on each run.
  logger.error('store.unavailable', 'Store not available at startup; petting runs will retry', { error: shortError(err) })
}
if (process.env.KV_REST_API_URL || process.env.KV_REST_API_TOKEN) {
  logger.warn('config.upstash_ignored', 'KV_REST_API_URL / KV_REST_API_TOKEN are set but ignored: Upstash is no longer used')
}
startCron()

const server = createServer(toNodeListener(app))
server.listen(port, '0.0.0.0', () => {
  logger.info('server.listening', `Aavegotchi Petter listening on port ${port}`, { port })
})

// Graceful shutdown: stop scheduling, refuse new runs, let an in-flight run finish.
let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  logger.info('server.shutdown', `Received ${signal}; shutting down`, { signal })
  setShuttingDown(true)
  await stopCron()
  server.close()
  const deadline = Date.now() + parseInt(process.env.SHUTDOWN_GRACE_MS || '60000', 10)
  while (isRunInProgress() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500))
  }
  if (isRunInProgress()) {
    logger.warn('server.shutdown_timeout', 'In-flight run did not finish before shutdown grace period; a pending tx (if any) is checked on next start')
  }
  logger.info('server.stopped', 'Shutdown complete')
  process.exit(0)
}
process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('unhandledRejection', (reason) => {
  logger.error('process.unhandled_rejection', 'Unhandled promise rejection', { error: shortError(reason) })
})
process.on('uncaughtException', (err) => {
  logger.error('process.uncaught_exception', 'Uncaught exception; exiting so the service manager restarts petter', { error: shortError(err) })
  process.exit(1)
})

