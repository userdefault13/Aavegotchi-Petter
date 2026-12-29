/**
 * Single-run lock so two petting runs (cron + manual trigger, or two service
 * instances on the same host) cannot send at the same time.
 *
 * - In-process: a promise chain flag.
 * - Cross-process: an exclusive lock file in the data dir holding pid + time.
 *   A lock whose pid is dead, or older than LOCK_STALE_MS, is treated as stale.
 */
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { dataDir } from './store.js'
import { logger } from './logger.js'

let inProcess = false

export interface LockHandle {
  release(): Promise<void>
}

function staleMs(): number {
  const n = parseInt(process.env.LOCK_STALE_MS || '', 10)
  return Number.isFinite(n) && n > 0 ? n : 15 * 60 * 1000
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    return err?.code === 'EPERM'
  }
}

export function lockPath(): string {
  return join(dataDir(), 'petter-run.lock')
}

async function tryCreateLockFile(): Promise<boolean> {
  const path = lockPath()
  await fs.mkdir(dataDir(), { recursive: true })
  try {
    const fh = await fs.open(path, 'wx', 0o600)
    await fh.writeFile(JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }))
    await fh.close()
    return true
  } catch (err: any) {
    if (err?.code !== 'EEXIST') throw err
  }
  // Exists: is it stale?
  try {
    const raw = await fs.readFile(path, 'utf-8')
    const info = JSON.parse(raw) as { pid?: number; host?: string; at?: number }
    const age = Date.now() - (info.at ?? 0)
    const sameHost = !info.host || info.host === hostname()
    const dead = sameHost && typeof info.pid === 'number' && !pidAlive(info.pid)
    if (dead || age > staleMs()) {
      logger.warn('lock.stale', 'Removing stale run lock', { pid: info.pid, ageMs: age, dead })
      await fs.unlink(path).catch(() => undefined)
      return tryCreateLockFile()
    }
    return false
  } catch (err: any) {
    if (err?.code === 'ENOENT') return tryCreateLockFile()
    // Unreadable lock file older than stale window: remove it.
    const st = await fs.stat(path).catch(() => null)
    if (st && Date.now() - st.mtimeMs > staleMs()) {
      await fs.unlink(path).catch(() => undefined)
      return tryCreateLockFile()
    }
    return false
  }
}

/** Returns null when another run holds the lock. */
export async function acquireRunLock(): Promise<LockHandle | null> {
  if (inProcess) return null
  inProcess = true
  try {
    const ok = await tryCreateLockFile()
    if (!ok) {
      inProcess = false
      return null
    }
  } catch (err) {
    inProcess = false
    throw err
  }
  let released = false
  return {
    async release() {
      if (released) return
      released = true
      try {
        const raw = await fs.readFile(lockPath(), 'utf-8').catch(() => '')
        const info = raw ? (JSON.parse(raw) as { pid?: number }) : {}
        if (!info.pid || info.pid === process.pid) await fs.unlink(lockPath()).catch(() => undefined)
      } finally {
        inProcess = false
      }
    },
  }
}

export function isRunInProgress(): boolean {
  return inProcess
}
