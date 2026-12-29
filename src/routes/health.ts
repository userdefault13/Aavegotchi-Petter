import type { H3Event } from 'h3'
import { setResponseStatus } from 'h3'
import { getStore } from '../lib/store.js'
import { defaultRunning } from '../lib/redis.js'
import { getNextScheduledRun, scheduleIntervalMs } from '../cron.js'
import { isRunInProgress } from '../lib/lock.js'
import { formatEther } from 'viem'

const iso = (t?: number | null) => (t ? new Date(t).toISOString() : null)

/**
 * Public health. Always reports whether petting is actually happening, not just
 * whether the HTTP server is up. HTTP 200 when healthy/stopped, 503 when degraded.
 * No secrets or full RPC URLs are included.
 */
export async function getHealth(event: H3Event): Promise<object> {
  const now = Date.now()
  let storeOk = true
  let storeError: string | null = null
  let data
  try {
    await getStore().ping()
    data = await getStore().read()
  } catch (err) {
    storeOk = false
    storeError = err instanceof Error ? err.message : String(err)
  }

  const h = data?.health
  const running = data ? data.botState?.running ?? defaultRunning() : null
  const interval = scheduleIntervalMs(process.env.CRON_SCHEDULE || '0 * * * *')
  const factor = parseFloat(process.env.WATCHDOG_STALE_FACTOR || '2.5') || 2.5
  const reference = h?.lastSuccessfulRunAt ?? h?.startedAt ?? null
  const stale = running === true && reference !== null && now - reference > interval * factor

  const reasons: string[] = []
  if (!storeOk) reasons.push('store unavailable')
  if (stale) reasons.push('no successful run within expected interval')
  if (h?.wallet?.low) reasons.push('petting wallet balance low')
  if ((h?.consecutiveFailures ?? 0) >= 3) reasons.push(`${h?.consecutiveFailures} consecutive failed runs`)

  const status = !storeOk || stale || (h?.consecutiveFailures ?? 0) >= 3 ? 'degraded' : reasons.length ? 'warning' : 'ok'
  if (status === 'degraded') setResponseStatus(event, 503)

  return {
    status,
    ok: status !== 'degraded',
    service: 'aavegotchi-petter',
    timestamp: new Date(now).toISOString(),
    uptimeSec: Math.round(process.uptime()),
    reasons,
    bot: {
      running,
      runInProgress: isRunInProgress(),
    },
    lastSuccessfulPetAt: iso(h?.lastSuccessfulPetAt),
    lastSuccessfulPetTx: h?.lastSuccessfulPetTx ?? null,
    lastSuccessfulRunAt: iso(h?.lastSuccessfulRunAt),
    lastRunAt: iso(h?.lastRunFinishedAt),
    lastRunOutcome: h?.lastRunOutcome ?? null,
    lastError: h?.lastError ?? null,
    lastErrorAt: iso(h?.lastErrorAt),
    consecutiveFailures: h?.consecutiveFailures ?? 0,
    nextScheduledRunAt: iso(getNextScheduledRun() ?? h?.nextScheduledRunAt),
    pendingTx: h?.pendingTx ? { hash: h.pendingTx.hash, submittedAt: iso(h.pendingTx.submittedAt) } : null,
    delegatedOwners: data ? data.delegatedOwners.length : null,
    store: {
      ok: storeOk,
      kind: getStore().kind,
      error: storeError,
    },
    wallet: h?.wallet
      ? {
          address: h.wallet.address ?? null,
          balanceEth: h.wallet.balanceWei ? formatEther(BigInt(h.wallet.balanceWei)) : null,
          low: h.wallet.low ?? null,
          checkedAt: iso(h.wallet.checkedAt),
        }
      : null,
    watchdog: h?.watchdog ?? null,
  }
}
