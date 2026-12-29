/**
 * Sending interact() with nonce, gas and stuck-tx handling.
 *
 * Rules that keep us from double-sending:
 * - The tx hash is known before broadcast (we sign locally), and it is saved
 *   as `pendingTx` in the store BEFORE broadcasting.
 * - If a broadcast errors with a network/timeout error, we check whether the
 *   node knows the hash before retrying.
 * - A pending tx is resolved on the next run: confirmed -> record it;
 *   still unknown after PENDING_DROP_MS -> clear it (the gotchis' on-chain
 *   lastInteracted decides whether they still need a pet).
 * - "nonce too low" means a tx from this wallet already used that nonce; we
 *   look for our pending hash, otherwise re-read the nonce and retry.
 */
import {
  encodeFunctionData,
  keccak256,
  parseAbi,
  type Hex,
} from 'viem'
import { base } from 'viem/chains'
import type { PrivateKeyAccount } from 'viem/accounts'
import { getStore, type PendingTx, type Transaction } from './store.js'
import { getPublicClient, shortError, sleep, withReadRetry, type PetterPublicClient } from './rpc.js'
import { logger } from './logger.js'

export const AAVEGOTCHI_DIAMOND = '0xA99c4B08201F2913Db8D28e71d020c4298F29dBF' as const

export const INTERACT_ABI = parseAbi(['function interact(uint256[] calldata _tokenIds) external'])

export interface SendResult {
  status: 'confirmed' | 'reverted' | 'pending'
  hash: string
  receipt?: {
    blockNumber: bigint
    gasUsed: bigint
    effectiveGasPrice: bigint
    status: 'success' | 'reverted'
  }
  nonce: number
}

export function receiptTimeoutMs(): number {
  const n = parseInt(process.env.TX_RECEIPT_TIMEOUT_MS || '', 10)
  return Number.isFinite(n) && n >= 5000 ? n : 120_000
}

export function pendingDropMs(): number {
  const n = parseInt(process.env.PENDING_DROP_MS || '', 10)
  return Number.isFinite(n) && n >= 60_000 ? n : 30 * 60 * 1000
}

function maxFeeMultiplierBps(): bigint {
  const n = parseInt(process.env.TX_FEE_BUMP_BPS || '', 10)
  return BigInt(Number.isFinite(n) && n >= 10000 ? n : 12500) // 1.25x
}

type ErrKind = 'nonce-low' | 'underpriced' | 'already-known' | 'insufficient-funds' | 'transient' | 'fatal'

export function classifySendError(err: unknown): ErrKind {
  const e = err as any
  const text = [e?.shortMessage, e?.details, e?.message, e?.cause?.message, e?.cause?.details]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  if (/insufficient funds/.test(text)) return 'insufficient-funds'
  if (/nonce too low|nonce has already been used|invalid nonce/.test(text)) return 'nonce-low'
  if (/already known|known transaction|alreadyknown/.test(text)) return 'already-known'
  if (/underpriced|fee too low|max fee per gas less than block base fee|replacement/.test(text)) return 'underpriced'
  if (/timeout|timed out|fetch failed|econn|socket|network|429|502|503|504|rate limit|header not found/.test(text)) return 'transient'
  return 'fatal'
}

async function txKnown(client: PetterPublicClient, hash: Hex): Promise<boolean> {
  try {
    const tx = await client.getTransaction({ hash })
    return !!tx
  } catch {
    return false
  }
}

async function getReceiptIfAny(client: PetterPublicClient, hash: Hex) {
  try {
    return await client.getTransactionReceipt({ hash })
  } catch {
    return null
  }
}

export async function setPending(p: PendingTx | null): Promise<void> {
  await getStore().update((d) => {
    d.health.pendingTx = p
  })
}

export async function getPending(): Promise<PendingTx | null> {
  const d = await getStore().read()
  return d.health.pendingTx ?? null
}

export function receiptToTransaction(hash: string, receipt: { blockNumber: bigint; gasUsed: bigint; effectiveGasPrice: bigint }, tokenIds: string[], timestamp = Date.now()): Transaction {
  return {
    hash,
    timestamp,
    blockNumber: Number(receipt.blockNumber),
    gasUsed: receipt.gasUsed.toString(),
    gasCostWei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    tokenIds,
  }
}

/**
 * Check a previously broadcast tx. Returns what happened to it.
 */
export async function resolvePending(
  client: PetterPublicClient,
  pending: PendingTx
): Promise<'confirmed' | 'reverted' | 'still-pending' | 'dropped'> {
  const receipt = await getReceiptIfAny(client, pending.hash as Hex)
  if (receipt) {
    await recordMined(pending, receipt)
    return receipt.status === 'success' ? 'confirmed' : 'reverted'
  }
  const known = await txKnown(client, pending.hash as Hex)
  if (known) return 'still-pending'
  if (Date.now() - pending.submittedAt > pendingDropMs()) {
    logger.warn('tx.pending_dropped', 'Pending pet tx never showed up; clearing it', {
      hash: pending.hash,
      ageMs: Date.now() - pending.submittedAt,
    })
    await setPending(null)
    return 'dropped'
  }
  return 'still-pending'
}

async function recordMined(pending: PendingTx, receipt: { blockNumber: bigint; gasUsed: bigint; effectiveGasPrice: bigint; status: 'success' | 'reverted' }): Promise<void> {
  await getStore().update((d) => {
    d.health.pendingTx = null
    if (receipt.status === 'success') {
      if (!d.transactions.some((t) => t.hash === pending.hash)) {
        d.transactions.unshift(receiptToTransaction(pending.hash, receipt, pending.tokenIds))
        if (d.transactions.length > 100) d.transactions.length = 100
      }
      const secs = Math.floor(Date.now() / 1000)
      for (const id of pending.tokenIds) d.health.lastPetByToken[id] = secs
      d.health.lastSuccessfulPetAt = Date.now()
      d.health.lastSuccessfulPetTx = pending.hash
    }
  })
}

export async function sendInteract(opts: {
  account: PrivateKeyAccount
  tokenIds: string[]
  trigger: string
  client?: PetterPublicClient
  maxAttempts?: number
}): Promise<SendResult> {
  const client = opts.client ?? getPublicClient()
  const { account } = opts
  const data = encodeFunctionData({
    abi: INTERACT_ABI,
    functionName: 'interact',
    args: [opts.tokenIds.map((id) => BigInt(id))],
  })
  const maxAttempts = opts.maxAttempts ?? 4
  let feeBump = 10000n

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const nonce = await withReadRetry('getTransactionCount', () =>
      client.getTransactionCount({ address: account.address, blockTag: 'pending' })
    )

    // Gas estimation doubles as a simulation: a revert here means the call would fail.
    let gas: bigint
    try {
      const est = await client.estimateGas({ account: account.address, to: AAVEGOTCHI_DIAMOND, data })
      gas = (est * 120n) / 100n
    } catch (err) {
      const kind = classifySendError(err)
      if (kind === 'transient' && attempt < maxAttempts) {
        logger.warn('tx.estimate_retry', 'Gas estimation failed, retrying', { attempt, error: shortError(err) })
        await sleep(1000 * 2 ** (attempt - 1))
        continue
      }
      throw new Error(`interact() simulation failed: ${shortError(err)}`)
    }

    const fees = await withReadRetry('estimateFeesPerGas', () => client.estimateFeesPerGas())
    const maxFeePerGas = ((fees.maxFeePerGas ?? 0n) * feeBump) / 10000n
    const maxPriorityFeePerGas = ((fees.maxPriorityFeePerGas ?? 0n) * feeBump) / 10000n

    const serialized = await account.signTransaction({
      chainId: base.id,
      type: 'eip1559',
      to: AAVEGOTCHI_DIAMOND,
      data,
      nonce,
      gas,
      maxFeePerGas,
      maxPriorityFeePerGas,
    })
    const hash = keccak256(serialized)

    // Persist before broadcast so a crash in between is recoverable.
    await setPending({
      hash,
      nonce,
      tokenIds: opts.tokenIds,
      submittedAt: Date.now(),
      gasPriceWei: maxFeePerGas.toString(),
      trigger: opts.trigger,
    })

    logger.info('tx.broadcast', 'Broadcasting interact()', {
      hash,
      nonce,
      gotchis: opts.tokenIds.length,
      attempt,
      gas: gas.toString(),
    })

    try {
      await client.request({ method: 'eth_sendRawTransaction', params: [serialized] })
    } catch (err) {
      const kind = classifySendError(err)
      logger.warn('tx.broadcast_error', 'Broadcast returned an error', { hash, nonce, kind, attempt, error: shortError(err) })
      if (kind === 'already-known' || (kind === 'transient' && (await txKnown(client, hash)))) {
        // It reached a node. Fall through to waiting for the receipt.
      } else if (kind === 'insufficient-funds') {
        await setPending(null)
        throw new Error(`Petting wallet has insufficient ETH for gas: ${shortError(err)}`)
      } else if (kind === 'fatal') {
        await setPending(null)
        throw new Error(`Broadcast rejected: ${shortError(err)}`)
      } else if (attempt >= maxAttempts) {
        // Leave pendingTx set: the next run checks whether it landed.
        throw new Error(`Broadcast failed after ${attempt} attempts: ${shortError(err)}`)
      } else {
        if (kind === 'nonce-low') {
          // Maybe an earlier attempt of ours landed under this hash.
          const receipt = await getReceiptIfAny(client, hash)
          if (receipt) {
            return finish(hash, nonce, receipt)
          }
        }
        if (kind === 'underpriced') feeBump = (feeBump * maxFeeMultiplierBps()) / 10000n
        await setPending(null)
        await sleep(1000 * 2 ** (attempt - 1))
        continue
      }
    }

    // Wait for the receipt, polling so we can enforce our own timeout.
    const deadline = Date.now() + receiptTimeoutMs()
    while (Date.now() < deadline) {
      const receipt = await getReceiptIfAny(client, hash)
      if (receipt) return finish(hash, nonce, receipt)
      await sleep(3000)
    }

    // Not mined in time. Try to replace it with a higher-fee tx on the same nonce
    // if it is still not known; otherwise leave it pending for the next run.
    const known = await txKnown(client, hash)
    logger.warn('tx.receipt_timeout', 'Pet tx not mined before timeout', { hash, nonce, known, attempt })
    if (!known && attempt < maxAttempts) {
      feeBump = (feeBump * maxFeeMultiplierBps()) / 10000n
      await setPending(null)
      continue
    }
    return { status: 'pending', hash, nonce }
  }
  throw new Error('sendInteract: attempts exhausted')
}

async function finish(
  hash: string,
  nonce: number,
  receipt: { blockNumber: bigint; gasUsed: bigint; effectiveGasPrice: bigint; status: 'success' | 'reverted' }
): Promise<SendResult> {
  await getStore().update((d) => {
    d.health.pendingTx = null
  })
  return {
    status: receipt.status === 'success' ? 'confirmed' : 'reverted',
    hash,
    nonce,
    receipt: {
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      effectiveGasPrice: receipt.effectiveGasPrice,
      status: receipt.status,
    },
  }
}
