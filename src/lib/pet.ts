/**
 * Petting logic - ONLY calls interact() on the Aavegotchi diamond - no ETH transfers.
 */
import { parseAbi, formatEther, type Abi } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  getDelegatedOwners,
  getBotState,
  getPettingIntervalHours,
  addWorkerLogs,
  addError,
  setBotState,
  defaultRunning,
} from './redis.js'
import { getStore, StoreError, type RunRecord } from './store.js'
import { getPublicClient, shortError, withReadRetry, type PetterPublicClient } from './rpc.js'
import { acquireRunLock } from './lock.js'
import {
  AAVEGOTCHI_DIAMOND,
  getPending,
  receiptToTransaction,
  resolvePending,
  sendInteract,
} from './tx.js'
import { logger } from './logger.js'

const AAVEGOTCHI_ABI = [
  ...parseAbi([
    'function interact(uint256[] calldata _tokenIds) external',
    'function tokenIdsOfOwner(address _owner) external view returns (uint32[] memory)',
    'function isPetOperatorForAll(address _owner, address _operator) external view returns (bool)',
  ]),
  {
    name: 'getAavegotchi',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: '_tokenId', type: 'uint256' }],
    outputs: [
      {
        type: 'tuple',
        components: [
          { name: 'tokenId', type: 'uint256' },
          { name: 'name', type: 'string' },
          { name: 'owner', type: 'address' },
          { name: 'randomNumber', type: 'uint256' },
          { name: 'status', type: 'uint256' },
          { name: 'numericTraits', type: 'int16[6]' },
          { name: 'modifiedNumericTraits', type: 'int16[6]' },
          { name: 'equippedWearables', type: 'uint16[16]' },
          { name: 'collateral', type: 'address' },
          { name: 'escrow', type: 'address' },
          { name: 'stakedAmount', type: 'uint256' },
          { name: 'minimumStake', type: 'uint256' },
          { name: 'kinship', type: 'uint256' },
          { name: 'lastInteracted', type: 'uint256' },
          { name: 'experience', type: 'uint256' },
          { name: 'toNextLevel', type: 'uint256' },
          { name: 'usedSkillPoints', type: 'uint256' },
          { name: 'level', type: 'uint256' },
          { name: 'hauntId', type: 'uint256' },
          { name: 'baseRarityScore', type: 'uint256' },
          { name: 'modifiedRarityScore', type: 'uint256' },
          { name: 'locked', type: 'bool' },
          {
            name: 'items',
            type: 'tuple[]',
            components: [
              { name: 'balance', type: 'uint256' },
              { name: 'itemId', type: 'uint256' },
              { name: 'itemBalances', type: 'uint256[]' },
            ],
          },
        ],
      },
    ],
  },
] as const satisfies Abi

export type LogEntry = { timestamp: number; level: 'info' | 'warn' | 'error'; message: string }

export type RunTrigger = 'cron' | 'manual' | 'watchdog' | 'startup'

export interface RunPettingOptions {
  force?: boolean
  privateKey: string
  petterAddress: string
  baseRpcUrl?: string
  trigger?: RunTrigger
}

export type RunOutcome =
  | 'petted'
  | 'nothing-due'
  | 'no-gotchis'
  | 'stopped'
  | 'locked'
  | 'pending-tx'
  | 'shutting-down'
  | 'store-error'
  | 'error'

export interface RunPettingResult {
  success: boolean
  message: string
  petted?: number
  transactionHash?: string
  blockNumber?: number
  outcome: RunOutcome
}

export function lowBalanceWei(): bigint {
  const eth = parseFloat(process.env.LOW_BALANCE_WARN_ETH || '0.002')
  const v = Number.isFinite(eth) && eth >= 0 ? eth : 0.002
  return BigInt(Math.round(v * 1e6)) * 10n ** 12n
}

let shuttingDown = false
export function setShuttingDown(v: boolean): void {
  shuttingDown = v
}

/** Record run outcome in the store. Never throws: health bookkeeping must not break the loop. */
async function recordRun(rec: RunRecord, patch: { success: boolean; error?: string }): Promise<void> {
  try {
    await getStore().update((d) => {
      const h = d.health
      h.lastRunFinishedAt = rec.at
      h.lastRunOutcome = rec.outcome
      h.lastRunTrigger = rec.trigger
      h.runs.unshift(rec)
      if (h.runs.length > 50) h.runs.length = 50
      if (patch.success) {
        h.lastSuccessfulRunAt = rec.at
        h.consecutiveFailures = 0
      } else {
        h.consecutiveFailures = (h.consecutiveFailures || 0) + 1
        h.lastError = patch.error
        h.lastErrorAt = rec.at
      }
    })
  } catch (err) {
    logger.error('store.health_write_failed', 'Could not record run health', { error: shortError(err) })
  }
}

async function safeAddError(message: string, type: string): Promise<void> {
  try {
    await addError({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, timestamp: Date.now(), message, type })
  } catch (err) {
    logger.error('store.error_write_failed', 'Could not save error entry', { error: shortError(err) })
  }
}

async function checkWalletBalance(client: PetterPublicClient, address: `0x${string}`): Promise<{ balanceWei: bigint; low: boolean }> {
  const balanceWei = await withReadRetry('getBalance', () => client.getBalance({ address }))
  const low = balanceWei < lowBalanceWei()
  try {
    await getStore().update((d) => {
      d.health.wallet = { address, balanceWei: balanceWei.toString(), checkedAt: Date.now(), low }
    })
  } catch {
    /* health only */
  }
  if (low) {
    logger.warn('wallet.low_balance', 'Petting wallet ETH balance is low; top it up so petting can keep paying gas', {
      address,
      balanceEth: formatEther(balanceWei),
      thresholdEth: formatEther(lowBalanceWei()),
    })
  }
  return { balanceWei, low }
}

/**
 * Run one petting pass. Never throws: every failure is returned as
 * { success: false } and recorded, so the scheduler keeps going.
 */
export async function runPetting(options: RunPettingOptions): Promise<RunPettingResult> {
  const trigger: RunTrigger = options.trigger ?? 'manual'
  const started = Date.now()

  if (shuttingDown) {
    logger.info('pet.run.skipped', 'Shutting down; not starting a new run', { trigger })
    return { success: true, message: 'Shutting down, skipped', petted: 0, outcome: 'shutting-down' }
  }

  let lock
  try {
    lock = await acquireRunLock()
  } catch (err) {
    const msg = `Could not acquire run lock: ${shortError(err)}`
    logger.error('pet.run.lock_error', msg, { trigger })
    await recordRun({ at: Date.now(), trigger, outcome: 'store-error', petted: 0, error: msg }, { success: false, error: msg })
    return { success: false, message: msg, petted: 0, outcome: 'store-error' }
  }
  if (!lock) {
    logger.warn('pet.run.locked', 'Another petting run is in progress; skipping this one', { trigger })
    return { success: true, message: 'Another run in progress, skipped', petted: 0, outcome: 'locked' }
  }

  try {
    return await runLocked(options, trigger, started)
  } finally {
    await lock.release()
  }
}

async function runLocked(options: RunPettingOptions, trigger: RunTrigger, started: number): Promise<RunPettingResult> {
  const { force = false, privateKey } = options
  const logs: LogEntry[] = []
  const log = (level: LogEntry['level'], msg: string) => {
    logs.push({ timestamp: Date.now(), level, message: msg })
  }
  const done = async (
    result: RunPettingResult,
    ok: boolean,
    error?: string
  ): Promise<RunPettingResult> => {
    try {
      await addWorkerLogs(logs)
    } catch (err) {
      logger.warn('store.log_write_failed', 'Could not save worker logs', { error: shortError(err) })
    }
    await recordRun(
      {
        at: Date.now(),
        trigger,
        outcome: result.outcome,
        petted: result.petted ?? 0,
        txHash: result.transactionHash,
        error,
        durationMs: Date.now() - started,
      },
      { success: ok, error }
    )
    logger[ok ? 'info' : 'error']('pet.run.end', result.message, {
      trigger,
      outcome: result.outcome,
      petted: result.petted ?? 0,
      txHash: result.transactionHash,
      durationMs: Date.now() - started,
    })
    return result
  }

  logger.info('pet.run.start', 'Starting petting run', { trigger, force })
  log('info', `Starting run (force=${force}, trigger=${trigger})`)

  try {
    await getStore().update((d) => {
      d.health.lastRunStartedAt = started
    })
  } catch {
    /* handled below */
  }

  // --- Store reads. A store failure must be loud and retried next tick, never "0 owners". ---
  let botState
  let pettingIntervalHours: number
  let delegatedOwners: string[]
  try {
    ;[botState, pettingIntervalHours, delegatedOwners] = await Promise.all([
      getBotState(),
      getPettingIntervalHours(),
      getDelegatedOwners(),
    ])
  } catch (err) {
    const msg = `Store unavailable: ${shortError(err)}`
    log('error', msg)
    logger.error('store.unavailable', msg, { trigger, storeError: err instanceof StoreError })
    await safeAddError(msg, 'StoreError')
    return done({ success: false, message: msg, petted: 0, outcome: 'store-error' }, false, msg)
  }

  const running = botState?.running ?? defaultRunning()
  log('info', `Petting interval: ${pettingIntervalHours}h`)

  if (!running && !force) {
    const msg = 'Bot is stopped. Skipping. Start the bot in the dashboard to run on schedule.'
    log('info', msg)
    return done({ success: true, message: msg, petted: 0, outcome: 'stopped' }, true)
  }

  if (!privateKey || !privateKey.startsWith('0x')) {
    const msg = 'PETTER_PRIVATE_KEY not configured'
    log('error', msg)
    return done({ success: false, message: msg, petted: 0, outcome: 'error' }, false, msg)
  }

  const client = getPublicClient(options.baseRpcUrl)
  const account = privateKeyToAccount(privateKey as `0x${string}`)
  const petterAddress = account.address
  if (options.petterAddress && options.petterAddress.toLowerCase() !== petterAddress.toLowerCase()) {
    logger.warn('wallet.address_mismatch', 'PETTER_ADDRESS does not match the address derived from PETTER_PRIVATE_KEY; using the derived address', {
      derived: petterAddress,
      configured: options.petterAddress,
    })
  }

  try {
    // --- Resolve a tx left pending by an earlier run before doing anything else. ---
    const pending = await getPending()
    if (pending) {
      const state = await resolvePending(client, pending)
      logger.info('tx.pending_check', `Earlier pet tx is ${state}`, { hash: pending.hash, state })
      if (state === 'still-pending') {
        const msg = `Earlier pet tx ${pending.hash} is still pending; not sending another`
        log('warn', msg)
        return done({ success: true, message: msg, petted: 0, outcome: 'pending-tx', transactionHash: pending.hash }, true)
      }
      if (state === 'confirmed') {
        log('info', `Earlier pet tx ${pending.hash} confirmed`)
      } else if (state === 'reverted') {
        log('warn', `Earlier pet tx ${pending.hash} reverted`)
        await safeAddError(`Pet tx ${pending.hash} reverted`, 'PettingError')
      }
    }

    await checkWalletBalance(client, petterAddress).catch((err) => {
      logger.warn('wallet.balance_check_failed', 'Could not read petting wallet balance', { error: shortError(err) })
    })

    // --- Collect gotchis. ---
    const delegatedLower = delegatedOwners
      .filter((o): o is string => typeof o === 'string' && o.length > 0)
      .map((o) => o.toLowerCase())
    const ownersToCheck = [...new Set([petterAddress.toLowerCase(), ...delegatedLower])]
    log('info', `Checking ${ownersToCheck.length} owner(s) for gotchis`)

    const allTokenIds: string[] = []
    let ownerReadFailures = 0
    for (const owner of ownersToCheck) {
      try {
        if (owner !== petterAddress.toLowerCase()) {
          const approved = await withReadRetry(`isPetOperatorForAll(${owner.slice(0, 10)})`, () =>
            client.readContract({
              address: AAVEGOTCHI_DIAMOND,
              abi: AAVEGOTCHI_ABI,
              functionName: 'isPetOperatorForAll',
              args: [owner as `0x${string}`, petterAddress],
            })
          )
          if (!approved) {
            log('warn', `Owner ${owner.slice(0, 10)}... has not approved the petter (or revoked); skipping`)
            continue
          }
        }
        const tokenIds = await withReadRetry(`tokenIdsOfOwner(${owner.slice(0, 10)})`, () =>
          client.readContract({
            address: AAVEGOTCHI_DIAMOND,
            abi: AAVEGOTCHI_ABI,
            functionName: 'tokenIdsOfOwner',
            args: [owner as `0x${string}`],
          })
        )
        const ids = Array.isArray(tokenIds) ? tokenIds.map((id: bigint) => id.toString()) : []
        allTokenIds.push(...ids)
        log('info', `Owner ${owner.slice(0, 10)}...: ${ids.length} gotchi(s)`)
      } catch (err) {
        ownerReadFailures++
        const msg = `Reading gotchis for ${owner.slice(0, 10)}... failed: ${shortError(err)}`
        log('error', msg)
        logger.error('rpc.owner_read_failed', msg, { trigger })
      }
    }
    const uniqueTokenIds = [...new Set(allTokenIds)]

    if (ownerReadFailures > 0 && ownerReadFailures === ownersToCheck.length) {
      const msg = `Could not read gotchis for any of ${ownersToCheck.length} owner(s) (RPC failure)`
      await safeAddError(msg, 'RpcError')
      return done({ success: false, message: msg, petted: 0, outcome: 'error' }, false, msg)
    }

    if (uniqueTokenIds.length === 0) {
      const msg =
        delegatedOwners.length > 0
          ? 'No Aavegotchis found for delegated owners'
          : 'No delegated owners or Aavegotchis found'
      log(delegatedOwners.length === 0 ? 'warn' : 'info', msg)
      if (delegatedOwners.length === 0) {
        logger.warn('pet.no_delegated_owners', 'Delegated-owners list is empty; only gotchis owned by the petter wallet are checked', { trigger })
      }
      await setBotState({ ...(botState ?? { running }), lastRun: Date.now(), lastRunMessage: msg }).catch(() => undefined)
      return done({ success: ownerReadFailures === 0, message: msg, petted: 0, outcome: 'no-gotchis' }, ownerReadFailures === 0, ownerReadFailures ? msg : undefined)
    }

    // --- Per-gotchi scheduling: only pet gotchis due in this window. ---
    let readyToPet: string[] = []
    if (force) {
      readyToPet = [...uniqueTokenIds]
    } else {
      const block = await withReadRetry('getBlock', () => client.getBlock({ blockTag: 'latest' }))
      const nowSecs = Number(block?.timestamp ?? BigInt(Math.floor(Date.now() / 1000)))
      const store = await getStore().read()
      const localLast = store.health.lastPetByToken || {}
      const windowSecs = pettingIntervalHours * 3600
      let readFailures = 0
      let skippedLocal = 0
      for (const tokenId of uniqueTokenIds) {
        const local = localLast[tokenId]
        if (local && nowSecs - local < windowSecs) {
          skippedLocal++
          continue
        }
        try {
          const gotchi = await withReadRetry(`getAavegotchi(${tokenId})`, () =>
            client.readContract({
              address: AAVEGOTCHI_DIAMOND,
              abi: AAVEGOTCHI_ABI,
              functionName: 'getAavegotchi',
              args: [BigInt(tokenId)],
            })
          )
          const lastInteracted = Number((gotchi as { lastInteracted: bigint }).lastInteracted)
          if ((nowSecs - lastInteracted) / 3600 >= pettingIntervalHours) readyToPet.push(tokenId)
        } catch (err) {
          readFailures++
          log('warn', `getAavegotchi(${tokenId}) failed: ${shortError(err)}; will retry next run`)
        }
      }
      log('info', `${readyToPet.length} of ${uniqueTokenIds.length} gotchi(s) due (${skippedLocal} already petted by us this window, ${readFailures} unreadable)`)
      if (readFailures > 0 && readFailures + skippedLocal === uniqueTokenIds.length && readyToPet.length === 0) {
        const msg = `Could not read kinship for ${readFailures} gotchi(s) (RPC failure)`
        await safeAddError(msg, 'RpcError')
        return done({ success: false, message: msg, petted: 0, outcome: 'error' }, false, msg)
      }
    }

    if (readyToPet.length === 0) {
      const msg = `No Aavegotchis ready for kinship (${pettingIntervalHours}h cooldown). Checked ${uniqueTokenIds.length} gotchis.`
      log('info', msg)
      await setBotState({ ...(botState ?? { running }), lastRun: Date.now(), lastRunMessage: msg }).catch(() => undefined)
      return done({ success: true, message: msg, petted: 0, outcome: 'nothing-due' }, true)
    }

    log('info', `Petting ${readyToPet.length} gotchi(s)`)
    const sent = await sendInteract({ account, tokenIds: readyToPet, trigger, client })

    if (sent.status === 'pending') {
      const msg = `Pet tx ${sent.hash} broadcast but not confirmed yet; will check next run`
      log('warn', msg)
      return done({ success: true, message: msg, petted: 0, outcome: 'pending-tx', transactionHash: sent.hash }, true)
    }

    if (sent.status === 'reverted') {
      const msg = `Pet tx ${sent.hash} reverted on-chain`
      log('error', msg)
      await safeAddError(msg, 'PettingError')
      await setBotState({ ...(botState ?? { running }), lastError: msg, lastRunMessage: undefined }).catch(() => undefined)
      return done({ success: false, message: msg, petted: 0, outcome: 'error', transactionHash: sent.hash }, false, msg)
    }

    const receipt = sent.receipt!
    const txRecord = receiptToTransaction(sent.hash, receipt, readyToPet)
    await getStore().update((d) => {
      if (!d.transactions.some((t) => t.hash === sent.hash)) {
        d.transactions.unshift(txRecord)
        if (d.transactions.length > 100) d.transactions.length = 100
      }
      const secs = Math.floor(Date.now() / 1000)
      for (const id of readyToPet) d.health.lastPetByToken[id] = secs
      d.health.lastSuccessfulPetAt = Date.now()
      d.health.lastSuccessfulPetTx = sent.hash
    })

    const msg = `Petted ${readyToPet.length} Aavegotchi(s)`
    log('info', `Tx ${sent.hash} confirmed`)
    await setBotState({
      ...(botState ?? { running }),
      running: true,
      lastRun: Date.now(),
      lastError: undefined,
      lastRunMessage: msg,
    }).catch(() => undefined)

    return done(
      {
        success: true,
        message: msg,
        petted: readyToPet.length,
        transactionHash: sent.hash,
        blockNumber: Number(receipt.blockNumber),
        outcome: 'petted',
      },
      true
    )
  } catch (err) {
    const msg = err instanceof StoreError ? `Store unavailable: ${shortError(err)}` : `Petting failed: ${shortError(err)}`
    log('error', msg)
    await safeAddError(msg, err instanceof StoreError ? 'StoreError' : 'PettingError')
    await setBotState({ ...(botState ?? { running }), lastError: msg, lastRunMessage: undefined }).catch(() => undefined)
    return done(
      { success: false, message: msg, petted: 0, outcome: err instanceof StoreError ? 'store-error' : 'error' },
      false,
      msg
    )
  }
}
