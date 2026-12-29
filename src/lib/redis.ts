/**
 * Storage facade. Keeps the function names the routes already import.
 *
 * Previously this module talked to Upstash KV (`@upstash/redis`, env
 * KV_REST_API_URL / KV_REST_API_TOKEN) for `delegated:owners` and kept the
 * rest in memory. It now delegates to the local store in `store.ts`.
 * The Upstash env vars are ignored.
 */
import { getStore } from './store.js'
import type {
  BotState,
  ErrorLog,
  ManualTriggerLog,
  Transaction,
  WorkerLogEntry,
} from './store.js'

export type { BotState, ErrorLog, ManualTriggerLog, Transaction, WorkerLogEntry }

const MAX_WORKER_LOGS = 200
const MAX_TRANSACTIONS = 100
const MAX_MANUAL = 100
const MAX_ERRORS = 100

function pushCapped<T>(list: T[], item: T, max: number): void {
  list.unshift(item)
  if (list.length > max) list.length = max
}

export async function addWorkerLogs(entries: WorkerLogEntry[]): Promise<void> {
  if (!entries.length) return
  await getStore().update((d) => {
    for (const e of entries) pushCapped(d.workerLogs, e, MAX_WORKER_LOGS)
  })
}

export async function getWorkerLogs(limit = 100): Promise<WorkerLogEntry[]> {
  const d = await getStore().read()
  return d.workerLogs.slice(0, limit)
}

export async function getBotState(): Promise<BotState | null> {
  const d = await getStore().read()
  return d.botState ?? { running: defaultRunning() }
}

/**
 * Bot state used to be in memory and reset to "stopped" on every restart, so a
 * restart silently stopped scheduled petting. With no saved state, the bot now
 * starts as running unless PETTER_DEFAULT_RUNNING=false.
 */
export function defaultRunning(): boolean {
  return (process.env.PETTER_DEFAULT_RUNNING ?? 'true').toLowerCase() !== 'false'
}

export async function setBotState(state: BotState): Promise<void> {
  await getStore().update((d) => {
    d.botState = state
  })
}

export async function addTransaction(transaction: Transaction): Promise<void> {
  await getStore().update((d) => {
    if (d.transactions.some((t) => t.hash === transaction.hash)) return
    pushCapped(d.transactions, transaction, MAX_TRANSACTIONS)
  })
}

export async function getTransactions(limit = 50): Promise<Transaction[]> {
  const d = await getStore().read()
  return d.transactions.slice(0, limit)
}

export async function clearTransactions(): Promise<void> {
  await getStore().update((d) => {
    d.transactions = []
  })
}

export async function setTransactions(transactions: Transaction[]): Promise<void> {
  await getStore().update((d) => {
    d.transactions = transactions.slice(0, MAX_TRANSACTIONS)
  })
}

export async function getTransaction(hash: string): Promise<Transaction | null> {
  const transactions = await getTransactions(MAX_TRANSACTIONS)
  return transactions.find((t) => t.hash === hash) || null
}

export async function addManualTriggerLog(log: ManualTriggerLog): Promise<void> {
  await getStore().update((d) => {
    pushCapped(d.manualTriggers, log, MAX_MANUAL)
  })
}

export async function getManualTriggerLogs(limit = 50): Promise<ManualTriggerLog[]> {
  const d = await getStore().read()
  return d.manualTriggers.slice(0, limit)
}

export async function clearManualTriggerLogs(): Promise<void> {
  await getStore().update((d) => {
    d.manualTriggers = []
  })
}

export async function addError(error: ErrorLog): Promise<void> {
  await getStore().update((d) => {
    pushCapped(d.errors, error, MAX_ERRORS)
  })
}

export async function getErrors(limit = 50): Promise<ErrorLog[]> {
  const d = await getStore().read()
  return d.errors.slice(0, limit)
}

export async function clearErrors(): Promise<void> {
  await getStore().update((d) => {
    d.errors = []
  })
}

/** Throws StoreError when the store is unreadable (never silently returns []). */
export async function getDelegatedOwners(): Promise<string[]> {
  const d = await getStore().read()
  return d.delegatedOwners
}

/** Startup hook (kept for index.ts). Creates the store and imports legacy owners once. */
export async function initStore(): Promise<void> {
  await getStore().ping()
}

export async function addDelegatedOwner(owner: string): Promise<void> {
  if (!owner || typeof owner !== 'string') return
  const normalized = owner.toLowerCase()
  await getStore().update((d) => {
    if (!d.delegatedOwners.includes(normalized)) d.delegatedOwners.push(normalized)
  })
}

export async function removeDelegatedOwner(owner: string): Promise<void> {
  if (!owner || typeof owner !== 'string') return
  const normalized = owner.toLowerCase()
  await getStore().update((d) => {
    d.delegatedOwners = d.delegatedOwners.filter((o) => o !== normalized)
  })
}

export async function clearAllDelegatedOwners(): Promise<number> {
  return getStore().update((d) => {
    const count = d.delegatedOwners.length
    d.delegatedOwners = []
    return count
  })
}

export async function isDelegatedOwner(owner: string): Promise<boolean> {
  if (!owner || typeof owner !== 'string') return false
  const owners = await getDelegatedOwners()
  return owners.includes(owner.toLowerCase())
}

export const DEFAULT_PETTING_INTERVAL = 12
export const MIN_INTERVAL_HOURS = 30 / 3600

export async function getPettingIntervalHours(): Promise<number> {
  const d = await getStore().read()
  const val = d.pettingIntervalHours
  if (typeof val === 'number' && !isNaN(val) && val >= MIN_INTERVAL_HOURS && val <= 24) return val
  return DEFAULT_PETTING_INTERVAL
}

export async function setPettingIntervalHours(hours: number): Promise<void> {
  const clamped = Math.max(MIN_INTERVAL_HOURS, Math.min(24, hours))
  await getStore().update((d) => {
    d.pettingIntervalHours = clamped
  })
}
