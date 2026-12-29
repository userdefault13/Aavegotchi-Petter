import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileStore, StoreError, setStore } from '../src/lib/store.js'
import {
  getDelegatedOwners,
  addDelegatedOwner,
  removeDelegatedOwner,
  getBotState,
  setBotState,
  getPettingIntervalHours,
  setPettingIntervalHours,
  addTransaction,
  getTransactions,
} from '../src/lib/redis.js'
import { acquireRunLock, lockPath } from '../src/lib/lock.js'

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'petter-store-'))
}

test('file store imports legacy delegated-owners.json once', async () => {
  const dir = await tmp()
  await writeFile(join(dir, 'delegated-owners.json'), JSON.stringify(['0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']))
  const s = new FileStore(join(dir, 'petter-store.json'), join(dir, 'delegated-owners.json'))
  const d = await s.read()
  assert.deepEqual(d.delegatedOwners, [
    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  ])
  assert.deepEqual(d.migratedFrom, [join(dir, 'delegated-owners.json')])
  await rm(dir, { recursive: true, force: true })
})

test('delegated owners, bot state and interval survive a restart', async () => {
  const dir = await tmp()
  process.env.PETTER_DATA_DIR = dir
  setStore(null)
  await addDelegatedOwner('0x1111111111111111111111111111111111111111')
  await setBotState({ running: true, lastRun: 123 })
  await setPettingIntervalHours(6)
  await addTransaction({ hash: '0xabc', timestamp: 1, blockNumber: 1, gasUsed: '1', tokenIds: ['5'] })

  // Simulate restart: drop the in-process store instance.
  setStore(null)
  assert.deepEqual(await getDelegatedOwners(), ['0x1111111111111111111111111111111111111111'])
  assert.equal((await getBotState())?.running, true)
  assert.equal(await getPettingIntervalHours(), 6)
  assert.equal((await getTransactions()).length, 1)

  await removeDelegatedOwner('0x1111111111111111111111111111111111111111')
  setStore(null)
  assert.deepEqual(await getDelegatedOwners(), [])
  await rm(dir, { recursive: true, force: true })
})

test('corrupt store throws instead of returning an empty owner list, and is not overwritten', async () => {
  const dir = await tmp()
  const path = join(dir, 'petter-store.json')
  await writeFile(path, '{not json')
  process.env.PETTER_DATA_DIR = dir
  setStore(new FileStore(path, join(dir, 'delegated-owners.json')))
  await assert.rejects(() => getDelegatedOwners(), StoreError)
  await assert.rejects(() => addDelegatedOwner('0x1111111111111111111111111111111111111111'), StoreError)
  assert.equal(await readFile(path, 'utf-8'), '{not json')
  await rm(dir, { recursive: true, force: true })
})

test('unwritable store directory is reported by ping', async () => {
  if (process.getuid && process.getuid() === 0) return // root ignores permissions
  const dir = await tmp()
  const s = new FileStore(join(dir, 'petter-store.json'), join(dir, 'delegated-owners.json'))
  await s.ping()
  await chmod(dir, 0o500)
  await assert.rejects(() => s.ping(), StoreError)
  await chmod(dir, 0o700)
  await rm(dir, { recursive: true, force: true })
})

test('run lock: second acquire fails until release; stale lock from dead pid is cleared', async () => {
  const dir = await tmp()
  process.env.PETTER_DATA_DIR = dir
  const a = await acquireRunLock()
  assert.ok(a)
  const b = await acquireRunLock()
  assert.equal(b, null)
  await a!.release()
  const c = await acquireRunLock()
  assert.ok(c)
  await c!.release()

  // Lock left by a crashed process (pid that does not exist)
  await writeFile(lockPath(), JSON.stringify({ pid: 2 ** 22 + 12345, host: (await import('node:os')).hostname(), at: Date.now() }))
  const d = await acquireRunLock()
  assert.ok(d, 'stale lock should be taken over')
  await d!.release()
  await rm(dir, { recursive: true, force: true })
})
