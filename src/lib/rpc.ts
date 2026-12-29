/**
 * Base RPC access with failover.
 *
 * URLs, in order: BASE_RPC_URLS (comma-separated), then BASE_RPC_URL, then
 * public Base endpoints. viem's fallback transport moves to the next URL when
 * one errors or times out. Every request has a timeout (RPC_TIMEOUT_MS, default 15s).
 */
import { createPublicClient, fallback, http, type PublicClient } from 'viem'
import { base } from 'viem/chains'
import { logger } from './logger.js'

export const PUBLIC_BASE_RPCS = [
  'https://mainnet.base.org',
  'https://base-rpc.publicnode.com',
  'https://base.llamarpc.com',
  'https://1rpc.io/base',
]

export function rpcTimeoutMs(): number {
  const n = parseInt(process.env.RPC_TIMEOUT_MS || '', 10)
  return Number.isFinite(n) && n >= 1000 ? n : 15_000
}

export function getRpcUrls(extra?: string): string[] {
  const list: string[] = []
  const add = (u?: string) => {
    const t = (u || '').trim()
    if (/^https?:\/\//i.test(t) && !list.includes(t)) list.push(t)
  }
  for (const u of (process.env.BASE_RPC_URLS || '').split(',')) add(u)
  add(extra)
  add(process.env.BASE_RPC_URL)
  if ((process.env.RPC_DISABLE_PUBLIC_FALLBACKS || '').toLowerCase() !== 'true') {
    for (const u of PUBLIC_BASE_RPCS) add(u)
  }
  if (list.length === 0) add(PUBLIC_BASE_RPCS[0])
  return list
}

/** Hide API keys that providers put in the URL path or query. */
export function safeRpcLabel(url: string): string {
  try {
    const u = new URL(url)
    return u.host
  } catch {
    return 'invalid-url'
  }
}

export type PetterPublicClient = PublicClient

let cached: { key: string; client: PetterPublicClient } | null = null

export function getPublicClient(extra?: string): PetterPublicClient {
  const urls = getRpcUrls(extra)
  const timeout = rpcTimeoutMs()
  const key = urls.join(',') + '|' + timeout
  if (cached && cached.key === key) return cached.client
  const transports = urls.map((url) =>
    http(url, {
      timeout,
      retryCount: 1,
      retryDelay: 500,
      onFetchRequest: undefined,
    })
  )
  const client = createPublicClient({
    chain: base,
    transport: transports.length === 1 ? transports[0] : fallback(transports, { rank: false, retryCount: 0 }),
  }) as PetterPublicClient
  cached = { key, client }
  logger.info('rpc.configured', 'RPC endpoints configured', {
    endpoints: urls.map(safeRpcLabel),
    timeoutMs: timeout,
  })
  return client
}

/** Retry a read with exponential backoff. Reads are safe to repeat. */
export async function withReadRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = 3,
  baseDelayMs = 750
): Promise<T> {
  let lastErr: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (i < attempts - 1) {
        const delay = baseDelayMs * 2 ** i
        logger.warn('rpc.read_retry', `${label} failed, retrying`, {
          attempt: i + 1,
          delayMs: delay,
          error: shortError(err),
        })
        await sleep(delay)
      }
    }
  }
  throw lastErr
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function shortError(err: unknown, max = 300): string {
  const anyErr = err as any
  const msg = anyErr?.shortMessage || (err instanceof Error ? err.message : String(err))
  return String(msg).split('\n')[0].slice(0, max)
}
