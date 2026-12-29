/**
 * Petter storage.
 *
 * Upstash KV (Redis) is retired. The only thing Petter kept there was the
 * delegated-owners list (`delegated:owners`). Everything else (bot state,
 * petting interval, tx history, logs, errors) used to live in process memory
 * and was lost on every restart.
 *
 * Now all of it lives in one JSON file on the host (default
 * `data/petter-store.json`, dir overridable with PETTER_DATA_DIR), written
 * atomically (temp file + fsync + rename). `redis.ts` keeps the old function
 * names and delegates here, so routes did not need to change.
 */
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { logger } from './logger.js'

export interface Transaction {
  hash: string
  timestamp: number
  blockNumber: number
  gasUsed: string
  gasCostWei?: string
  tokenIds: string[]
}

export interface ErrorLog {
  id: string
  timestamp: number
  message: string
  stack?: string
  type: string
}

export interface WorkerLogEntry {
  timestamp: number
  level: 'info' | 'warn' | 'error'
  message: string
}

export interface ManualTriggerLog {
  id: string
  timestamp: number
  message: string
  petted?: number
}

export interface BotState {
  running: boolean
  lastRun?: number
  lastError?: string
  lastRunMessage?: string
}

/** A pet tx that was broadcast but whose receipt we have not recorded yet. */
export interface PendingTx {
  hash: string
  nonce: number
  tokenIds: string[]
  submittedAt: number
  gasPriceWei?: string
  trigger: string
}

export interface RunRecord {
  at: number
  trigger: string
  outcome: string
  petted: number
  txHash?: string
  error?: string
  durationMs?: number
}

export interface HealthState {
  startedAt?: number
  lastRunStartedAt?: number
  lastRunFinishedAt?: number
  lastRunOutcome?: string
  lastRunTrigger?: string
  /** Last run that finished without an error (includes "nothing due" runs). */
  lastSuccessfulRunAt?: number
  /** Last confirmed interact() tx. */
  lastSuccessfulPetAt?: number
  lastSuccessfulPetTx?: string
  lastError?: string
  lastErrorAt?: number
  consecutiveFailures: number
  nextScheduledRunAt?: number
  watchdog?: {
    lastCheckAt?: number
    lastActionAt?: number
    lastAction?: string
    recoveries: number
  }
  wallet?: {
    address?: string
    balanceWei?: string
    checkedAt?: number
    low?: boolean
  }
  rpc?: {
    activeUrl?: string
    lastOkAt?: number
    lastErrorAt?: number
    lastError?: string
  }
  pendingTx?: PendingTx | null
  /** tokenId -> unix seconds when we last confirmed a pet for it. */
  lastPetByToken: Record<string, number>
  runs: RunRecord[]
}

export interface StoreData {
  version: 1
  delegatedOwners: string[]
  botState: BotState | null
  pettingIntervalHours: number | null
  transactions: Transaction[]
  errors: ErrorLog[]
  workerLogs: WorkerLogEntry[]
  manualTriggers: ManualTriggerLog[]
  health: HealthState
  migratedFrom?: string[]
}

export class StoreError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'StoreError'
  }
}

export interface PetterStore {
  readonly kind: string
  /** Throws StoreError if the store cannot be read or written. */
  ping(): Promise<void>
  read(): Promise<StoreData>
  update<T>(mutator: (data: StoreData) => T | Promise<T>): Promise<T>
  location(): string
}

export function emptyStoreData(): StoreData {
  return {
    version: 1,
    delegatedOwners: [],
    botState: null,
    pettingIntervalHours: null,
    transactions: [],
    errors: [],
    workerLogs: [],
    manualTriggers: [],
    health: { consecutiveFailures: 0, lastPetByToken: {}, runs: [], pendingTx: null },
  }
}

export function dataDir(): string {
  return process.env.PETTER_DATA_DIR || join(process.cwd(), 'data')
}

function normalizeOwners(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const out: string[] = []
  for (const item of list) {
    const addr = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as any).address === 'string' ? (item as any).address : ''
    const lower = addr.trim().toLowerCase()
    if (/^0x[a-f0-9]{40}$/.test(lower) && !out.includes(lower)) out.push(lower)
  }
  return out
}

function coerce(raw: unknown): StoreData {
  const base = emptyStoreData()
  if (!raw || typeof raw !== 'object') throw new StoreError('store file is not a JSON object')
  const r = raw as Partial<StoreData>
  const health = { ...base.health, ...(r.health ?? {}) }
  health.lastPetByToken = health.lastPetByToken ?? {}
  health.runs = Array.isArray(health.runs) ? health.runs : []
  health.consecutiveFailures = Number(health.consecutiveFailures) || 0
  return {
    version: 1,
    delegatedOwners: normalizeOwners(r.delegatedOwners),
    botState: r.botState ?? null,
    pettingIntervalHours: typeof r.pettingIntervalHours === 'number' ? r.pettingIntervalHours : null,
    transactions: Array.isArray(r.transactions) ? r.transactions : [],
    errors: Array.isArray(r.errors) ? r.errors : [],
    workerLogs: Array.isArray(r.workerLogs) ? r.workerLogs : [],
    manualTriggers: Array.isArray(r.manualTriggers) ? r.manualTriggers : [],
    health,
    migratedFrom: Array.isArray(r.migratedFrom) ? r.migratedFrom : undefined,
  }
}

async function writeAtomic(path: string, contents: string): Promise<void> {
  const dir = dirname(path)
  await fs.mkdir(dir, { recursive: true })
  const tmp = join(dir, `.${path.split('/').pop()}.${process.pid}.tmp`)
  const fh = await fs.open(tmp, 'w', 0o600)
  try {
    await fh.writeFile(contents, 'utf-8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  await fs.rename(tmp, path)
}

/**
 * JSON-file store. Reads re-load from disk when the file changed (so a manual
 * edit or a restore is picked up), and writes are serialized in-process.
 */
export class FileStore implements PetterStore {
  readonly kind = 'file'
  private cache: StoreData | null = null
  private cacheSig = ''
  private chain: Promise<unknown> = Promise.resolve()
  private lastError: string | null = null

  constructor(private readonly filePath: string, private readonly legacyOwnersPath: string) {}

  location(): string {
    return this.filePath
  }

  getLastError(): string | null {
    return this.lastError
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn)
    this.chain = next.catch(() => undefined)
    return next
  }

  private async load(): Promise<StoreData> {
    let stat
    try {
      stat = await fs.stat(this.filePath)
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        this.lastError = `cannot stat store: ${err?.code ?? err?.message}`
        throw new StoreError(this.lastError, err)
      }
      // First start on this store: create it, importing the legacy owners file if present.
      const data = emptyStoreData()
      const migrated = await this.importLegacyOwners(data)
      try {
        await writeAtomic(this.filePath, JSON.stringify(data, null, 2))
      } catch (werr: any) {
        this.lastError = `cannot create store: ${werr?.code ?? werr?.message}`
        throw new StoreError(this.lastError, werr)
      }
      logger.info('store.created', 'Created local petter store', {
        path: this.filePath,
        importedOwners: migrated ? data.delegatedOwners.length : 0,
      })
      const st = await fs.stat(this.filePath)
      this.cache = data
      this.cacheSig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`
      this.lastError = null
      return data
    }

    const sig = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`
    if (this.cache && sig === this.cacheSig) return this.cache

    let text: string
    try {
      text = await fs.readFile(this.filePath, 'utf-8')
    } catch (err: any) {
      this.lastError = `cannot read store: ${err?.code ?? err?.message}`
      throw new StoreError(this.lastError, err)
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (err) {
      // Do NOT reset to empty: that would silently drop the delegated owners.
      this.lastError = 'store file is corrupt (invalid JSON); refusing to overwrite it'
      throw new StoreError(this.lastError, err)
    }
    try {
      this.cache = coerce(parsed)
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      throw err
    }
    this.cacheSig = sig
    this.lastError = null
    return this.cache
  }

  private async importLegacyOwners(data: StoreData): Promise<boolean> {
    try {
      const raw = await fs.readFile(this.legacyOwnersPath, 'utf-8')
      const owners = normalizeOwners(JSON.parse(raw))
      data.delegatedOwners = owners
      data.migratedFrom = [this.legacyOwnersPath]
      return true
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        logger.warn('store.legacy_import_failed', 'Could not import legacy delegated-owners.json', {
          path: this.legacyOwnersPath,
          error: err?.message,
        })
      }
      return false
    }
  }

  async ping(): Promise<void> {
    await this.serialize(async () => {
      await this.load()
      // Check the directory is writable without touching the data.
      const probe = join(dirname(this.filePath), `.write-probe.${process.pid}`)
      try {
        await fs.writeFile(probe, 'ok')
        await fs.unlink(probe)
      } catch (err: any) {
        this.lastError = `store directory not writable: ${err?.code ?? err?.message}`
        throw new StoreError(this.lastError, err)
      }
    })
  }

  async read(): Promise<StoreData> {
    return this.serialize(async () => structuredClone(await this.load()))
  }

  async update<T>(mutator: (data: StoreData) => T | Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const current = await this.load()
      const draft = structuredClone(current)
      const result = await mutator(draft)
      try {
        await writeAtomic(this.filePath, JSON.stringify(draft, null, 2))
      } catch (err: any) {
        this.lastError = `cannot write store: ${err?.code ?? err?.message}`
        throw new StoreError(this.lastError, err)
      }
      const st = await fs.stat(this.filePath)
      this.cache = draft
      this.cacheSig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.ino}`
      this.lastError = null
      return result
    })
  }
}

/** In-memory store for tests. */
export class MemoryStore implements PetterStore {
  readonly kind = 'memory'
  private data: StoreData
  failWith: Error | null = null
  constructor(initial?: Partial<StoreData>) {
    this.data = coerce({ ...emptyStoreData(), ...(initial ?? {}) })
  }
  location(): string {
    return 'memory'
  }
  async ping(): Promise<void> {
    if (this.failWith) throw new StoreError(this.failWith.message, this.failWith)
  }
  async read(): Promise<StoreData> {
    if (this.failWith) throw new StoreError(this.failWith.message, this.failWith)
    return structuredClone(this.data)
  }
  async update<T>(mutator: (data: StoreData) => T | Promise<T>): Promise<T> {
    if (this.failWith) throw new StoreError(this.failWith.message, this.failWith)
    const draft = structuredClone(this.data)
    const r = await mutator(draft)
    this.data = draft
    return r
  }
}

let active: PetterStore | null = null

export function getStore(): PetterStore {
  if (!active) {
    const dir = dataDir()
    active = new FileStore(join(dir, 'petter-store.json'), join(dir, 'delegated-owners.json'))
  }
  return active
}

export function setStore(store: PetterStore | null): void {
  active = store
}
