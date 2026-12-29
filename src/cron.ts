/**
 * Scheduler + watchdog.
 *
 * The scheduler ticks every minute (SCHEDULER_TICK, default "* * * * *") and
 * starts a petting run when CRON_SCHEDULE (default hourly, "0 * * * *") is due.
 * A failed run is retried on later ticks with backoff instead of waiting for
 * the next scheduled slot.
 *
 * The watchdog checks every WATCHDOG_INTERVAL_MS (default 5 min). If the bot is
 * running and no run has completed successfully for longer than the expected
 * interval (WATCHDOG_STALE_FACTOR x schedule interval, default 2.5), it logs an
 * alert and triggers a recovery run. If a run has been stuck longer than
 * RUN_STUCK_MS (default 20 min), it logs a critical alert and exits so the
 * service manager (systemd Restart=always) starts a clean process.
 */
import cron, { type ScheduledTask } from 'node-cron'
import { runPetting, type RunPettingResult } from './lib/pet.js'
import { getStore } from './lib/store.js'
import { getBotState, defaultRunning } from './lib/redis.js'
import { isRunInProgress } from './lib/lock.js'
import { logger } from './lib/logger.js'
import { shortError } from './lib/rpc.js'

export interface SchedulerConfig {
  privateKey: string
  petterAddress: string
  baseRpcUrl?: string
}

let tasks: ScheduledTask[] = []
let watchdogTimer: NodeJS.Timeout | null = null
let nextDueAt: number | null = null
let retryAt: number | null = null
let failureStreak = 0
let currentRunStartedAt: number | null = null
let exitFn: (code: number) => void = (code) => process.exit(code)

export function setExitFn(fn: (code: number) => void): void {
  exitFn = fn
}

function scheduleExpr(): string {
  return process.env.CRON_SCHEDULE || '0 * * * *'
}

/** Approximate the gap between runs of common cron expressions. */
export function scheduleIntervalMs(expr: string): number {
  const parts = expr.trim().split(/\s+/)
  // 6-field (seconds) or 5-field
  const f = parts.length === 6 ? parts.slice(1) : parts
  const [min, hour, dom, mon, dow] = f
  const step = (s: string | undefined): number | null => {
    const m = s?.match(/^\*\/(\d+)$/)
    return m ? parseInt(m[1], 10) : null
  }
  if (parts.length === 6 && (parts[0] === '*' || step(parts[0]))) {
    return step(parts[0]) ? step(parts[0])! * 1000 : 60_000
  }
  if (min === '*') return 60_000
  const ms = step(min)
  if (ms) return ms * 60_000
  if (hour === '*') return 3_600_000
  const hs = step(hour)
  if (hs) return hs * 3_600_000
  if (dom === '*' && mon === '*' && dow === '*') return 24 * 3_600_000
  return 24 * 3_600_000
}

/**
 * Next time strictly after `from` that a cron expression fires (local time).
 * Supports the common forms: fixed or stepped minutes/hours, lists ("0,12"),
 * every day. Falls back to from + interval for anything else.
 */
export function nextCronTime(expr: string, from: number): number {
  const parts = expr.trim().split(/\s+/)
  const f = parts.length === 6 ? parts.slice(1) : parts
  const [min, hour, dom, mon, dow] = f
  const field = (spec: string | undefined, max: number): number[] | null => {
    if (spec === undefined) return null
    const out = new Set<number>()
    for (const piece of spec.split(',')) {
      let m
      if (piece === '*') {
        for (let i = 0; i <= max; i++) out.add(i)
      } else if ((m = piece.match(/^\*\/(\d+)$/))) {
        const st = parseInt(m[1], 10)
        if (st <= 0) return null
        for (let i = 0; i <= max; i += st) out.add(i)
      } else if ((m = piece.match(/^(\d+)-(\d+)(?:\/(\d+))?$/))) {
        const st = m[3] ? parseInt(m[3], 10) : 1
        for (let i = parseInt(m[1], 10); i <= parseInt(m[2], 10); i += st) out.add(i)
      } else if (/^\d+$/.test(piece)) {
        out.add(parseInt(piece, 10))
      } else {
        return null
      }
    }
    return [...out].sort((a, b) => a - b)
  }
  const mins = field(min, 59)
  const hours = field(hour, 23)
  if (!mins || !hours || mins.length === 0 || hours.length === 0) return from + scheduleIntervalMs(expr)
  const dayRestricted = !(dom === '*' && mon === '*' && dow === '*')
  const start = new Date(from)
  start.setSeconds(0, 0)
  for (let day = 0; day < 8; day++) {
    for (const h of hours) {
      for (const mi of mins) {
        const c = new Date(start)
        c.setDate(start.getDate() + day)
        c.setHours(h, mi, 0, 0)
        if (c.getTime() <= from) continue
        if (dayRestricted && dom !== '*') continue
        return c.getTime()
      }
    }
  }
  return from + scheduleIntervalMs(expr)
}

function num(name: string, def: number): number {
  const n = parseFloat(process.env[name] || '')
  return Number.isFinite(n) && n > 0 ? n : def
}

async function saveNext(): Promise<void> {
  try {
    await getStore().update((d) => {
      const candidates = [nextDueAt, retryAt].filter((x): x is number => typeof x === 'number')
      d.health.nextScheduledRunAt = candidates.length ? Math.min(...candidates) : undefined
    })
  } catch (err) {
    logger.warn('store.next_run_write_failed', 'Could not save next scheduled run', { error: shortError(err) })
  }
}

export function getNextScheduledRun(): number | null {
  const candidates = [nextDueAt, retryAt].filter((x): x is number => typeof x === 'number')
  return candidates.length ? Math.min(...candidates) : null
}

async function execute(trigger: 'cron' | 'watchdog' | 'startup', cfg: SchedulerConfig): Promise<RunPettingResult> {
  currentRunStartedAt = Date.now()
  try {
    const result = await runPetting({
      force: false,
      privateKey: cfg.privateKey,
      petterAddress: cfg.petterAddress,
      baseRpcUrl: cfg.baseRpcUrl,
      trigger,
    })
    if (result.outcome === 'locked' || result.outcome === 'shutting-down') return result
    if (result.success) {
      failureStreak = 0
      retryAt = null
    } else {
      failureStreak++
      const backoff = Math.min(30 * 60_000, 2 * 60_000 * 2 ** (failureStreak - 1))
      retryAt = Date.now() + backoff
      logger.warn('scheduler.retry_planned', 'Run failed; will retry with backoff', {
        trigger,
        failureStreak,
        retryInMs: backoff,
        message: result.message,
      })
    }
    return result
  } catch (err) {
    // runPetting should not throw, but never let the scheduler die.
    failureStreak++
    retryAt = Date.now() + Math.min(30 * 60_000, 2 * 60_000 * 2 ** (failureStreak - 1))
    logger.error('scheduler.unexpected_error', 'Petting run threw unexpectedly', { trigger, error: shortError(err) })
    return { success: false, message: shortError(err), outcome: 'error' }
  } finally {
    currentRunStartedAt = null
    await saveNext()
  }
}

export async function schedulerTick(cfg: SchedulerConfig, now = Date.now()): Promise<void> {
  const expr = scheduleExpr()
  if (nextDueAt === null) nextDueAt = nextCronTime(expr, now)
  const due = now >= nextDueAt
  const retryDue = retryAt !== null && now >= retryAt
  if (!due && !retryDue) return
  if (due) {
    do {
      nextDueAt = nextCronTime(expr, nextDueAt)
    } while (nextDueAt <= now)
  }
  if (isRunInProgress()) {
    logger.info('scheduler.busy', 'Run already in progress at scheduled time; will retry next tick', {})
    retryAt = now + 60_000
    return
  }
  await execute('cron', cfg)
}

export async function watchdogCheck(cfg: SchedulerConfig, now = Date.now()): Promise<string> {
  const interval = scheduleIntervalMs(scheduleExpr())
  const factor = num('WATCHDOG_STALE_FACTOR', 2.5)
  const stuckMs = num('RUN_STUCK_MS', 20 * 60_000)
  let action = 'ok'

  if (currentRunStartedAt && now - currentRunStartedAt > stuckMs) {
    logger.error('watchdog.run_stuck', 'A petting run has been stuck too long; exiting so the service manager restarts petter', {
      runAgeMs: now - currentRunStartedAt,
      stuckMs,
    })
    exitFn(1)
    return 'exit'
  }

  let running = defaultRunning()
  let h
  try {
    const [state, data] = await Promise.all([getBotState(), getStore().read()])
    running = state?.running ?? defaultRunning()
    h = data.health
    await getStore().update((d) => {
      d.health.watchdog = { ...(d.health.watchdog ?? { recoveries: 0 }), lastCheckAt: now }
    })
  } catch (err) {
    logger.error('watchdog.store_unavailable', 'Watchdog could not read the store; will check again next interval', {
      error: shortError(err),
    })
    return 'store-unavailable'
  }

  if (!running) return 'stopped'

  const reference = h.lastSuccessfulRunAt ?? h.startedAt ?? now
  const age = now - reference
  const threshold = interval * factor
  if (age > threshold && !isRunInProgress()) {
    // Don't fight the scheduler's own backoff: only recover if no retry is pending soon.
    logger.error('watchdog.stale', 'No successful petting run within the expected interval; triggering a recovery run', {
      lastSuccessfulRunAt: h.lastSuccessfulRunAt ? new Date(h.lastSuccessfulRunAt).toISOString() : null,
      ageMs: age,
      thresholdMs: threshold,
      consecutiveFailures: h.consecutiveFailures,
      lastError: h.lastError ?? null,
    })
    try {
      await getStore().update((d) => {
        const w = d.health.watchdog ?? { recoveries: 0 }
        d.health.watchdog = { ...w, lastActionAt: now, lastAction: 'recovery-run', recoveries: (w.recoveries || 0) + 1 }
      })
    } catch {
      /* ignore */
    }
    await execute('watchdog', cfg)
    action = 'recovery-run'
  }
  return action
}

export function startCron(cfg?: Partial<SchedulerConfig>): void {
  const config: SchedulerConfig = {
    privateKey: cfg?.privateKey ?? process.env.PETTER_PRIVATE_KEY ?? '',
    petterAddress: cfg?.petterAddress ?? process.env.PETTER_ADDRESS ?? '',
    baseRpcUrl: cfg?.baseRpcUrl ?? process.env.BASE_RPC_URL,
  }
  const expr = scheduleExpr()
  if (!cron.validate(expr)) {
    logger.error('scheduler.bad_cron', 'CRON_SCHEDULE is not a valid cron expression; using hourly', { expr })
    process.env.CRON_SCHEDULE = '0 * * * *'
  }
  if (!config.privateKey || !config.privateKey.startsWith('0x')) {
    logger.warn('scheduler.no_key', 'PETTER_PRIVATE_KEY not configured, scheduled petting disabled')
    return
  }

  const tickExpr = process.env.SCHEDULER_TICK || '* * * * *'
  nextDueAt = nextCronTime(scheduleExpr(), Date.now())
  tasks.push(
    cron.schedule(tickExpr, () => {
      schedulerTick(config).catch((err) => logger.error('scheduler.tick_error', 'Scheduler tick failed', { error: shortError(err) }))
    })
  )

  const wdInterval = num('WATCHDOG_INTERVAL_MS', 5 * 60_000)
  watchdogTimer = setInterval(() => {
    watchdogCheck(config).catch((err) => logger.error('watchdog.error', 'Watchdog check failed', { error: shortError(err) }))
  }, wdInterval)
  watchdogTimer.unref?.()

  logger.info('scheduler.started', 'Scheduled petting', {
    schedule: scheduleExpr(),
    intervalMs: scheduleIntervalMs(scheduleExpr()),
    nextRunAt: nextDueAt ? new Date(nextDueAt).toISOString() : null,
    watchdogIntervalMs: wdInterval,
  })
  void saveNext()

  if ((process.env.PETTER_RUN_ON_START ?? 'true').toLowerCase() !== 'false') {
    // Catch up after a restart or deploy instead of waiting for the next slot.
    setTimeout(() => {
      execute('startup', config).catch((err) => logger.error('scheduler.startup_error', 'Startup run failed', { error: shortError(err) }))
    }, num('PETTER_STARTUP_DELAY_MS', 10_000)).unref?.()
  }
}

export async function stopCron(): Promise<void> {
  for (const t of tasks) {
    try {
      await t.stop()
    } catch {
      /* ignore */
    }
  }
  tasks = []
  if (watchdogTimer) clearInterval(watchdogTimer)
  watchdogTimer = null
}
