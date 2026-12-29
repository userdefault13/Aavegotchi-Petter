import { createServer, type Server } from 'node:http'
import { decodeFunctionData, parseAbi, encodeAbiParameters, keccak256, parseTransaction, decodeFunctionData as dfd, type Hex } from 'viem'

const ABI = parseAbi([
  'function interact(uint256[] calldata _tokenIds) external',
  'function tokenIdsOfOwner(address _owner) external view returns (uint32[] memory)',
  'function isPetOperatorForAll(address _owner, address _operator) external view returns (bool)',
])

export interface MockChainOptions {
  owners?: Record<string, string[]>
  approved?: Record<string, boolean>
  lastInteracted?: Record<string, number>
  balanceWei?: bigint
  failAll?: boolean
  failBroadcastTimes?: number
  revertInteract?: boolean
}

export class MockChain {
  server: Server
  port = 0
  sent: { hash: string; raw: string }[] = []
  receipts = new Map<string, any>()
  calls: string[] = []
  opts: MockChainOptions
  nonce = 0
  constructor(opts: MockChainOptions = {}) {
    this.opts = opts
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const parsed = JSON.parse(body)
        const handle = (one: any) => this.rpc(one)
        const out = Array.isArray(parsed) ? parsed.map(handle) : handle(parsed)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(out))
      })
    })
  }
  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', () => r()))
    this.port = (this.server.address() as any).port
    return `http://127.0.0.1:${this.port}`
  }
  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()))
  }
  interacted(): string[][] {
    return this.sent.map((s) => {
      // raw tx: decode input via stored
      return (s as any).ids as string[]
    })
  }
  private rpc(req: { id: number; method: string; params: any[] }) {
    const { id, method, params } = req
    this.calls.push(method)
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    const err = (message: string) => ({ jsonrpc: '2.0', id, error: { code: -32000, message } })
    if (this.opts.failAll) return err('mock rpc down')
    const now = Math.floor(Date.now() / 1000)
    switch (method) {
      case 'eth_chainId':
        return ok('0x2105')
      case 'eth_blockNumber':
        return ok('0x100')
      case 'eth_getBlockByNumber':
        return ok({
          number: '0x100',
          timestamp: '0x' + now.toString(16),
          hash: '0x' + '11'.repeat(32),
          baseFeePerGas: '0x5f5e100',
          gasLimit: '0x1c9c380',
          gasUsed: '0x0',
          transactions: [],
        })
      case 'eth_getBalance':
        return ok('0x' + (this.opts.balanceWei ?? 10n ** 18n).toString(16))
      case 'eth_getTransactionCount':
        return ok('0x' + this.nonce.toString(16))
      case 'eth_gasPrice':
        return ok('0x5f5e100')
      case 'eth_maxPriorityFeePerGas':
        return ok('0xf4240')
      case 'eth_feeHistory':
        return ok({ oldestBlock: '0x1', baseFeePerGas: ['0x5f5e100', '0x5f5e100'], gasUsedRatio: [0.5], reward: [['0xf4240']] })
      case 'eth_call': {
        const data = params[0].data as Hex
        try {
          const dec = decodeFunctionData({ abi: ABI, data })
          if (dec.functionName === 'tokenIdsOfOwner') {
            const owner = String(dec.args[0]).toLowerCase()
            const ids = this.opts.owners?.[owner] ?? []
            return ok(encodeAbiParameters([{ type: 'uint32[]' }], [ids.map((x) => Number(x))]))
          }
          if (dec.functionName === 'isPetOperatorForAll') {
            const owner = String(dec.args[0]).toLowerCase()
            return ok(encodeAbiParameters([{ type: 'bool' }], [this.opts.approved?.[owner] ?? true]))
          }
        } catch {
          /* getAavegotchi below */
        }
        // getAavegotchi(uint256)
        const tokenId = BigInt('0x' + data.slice(10)).toString()
        const last = this.opts.lastInteracted?.[tokenId] ?? 0
        return ok(encodeGotchi(BigInt(tokenId), BigInt(last)))
      }
      case 'eth_estimateGas':
        if (this.opts.revertInteract) return err('execution reverted')
        return ok('0x30d40')
      case 'eth_sendRawTransaction': {
        if ((this.opts.failBroadcastTimes ?? 0) > 0) {
          this.opts.failBroadcastTimes!--
          return err('timeout')
        }
        const raw = params[0] as Hex
        const hash = keccak256(raw)
        const tx = parseTransaction(raw)
        let ids: string[] = []
        try {
          const dec = dfd({ abi: ABI, data: tx.data as Hex })
          if (dec.functionName === 'interact') ids = (dec.args[0] as readonly bigint[]).map(String)
        } catch { /* ignore */ }
        this.sent.push({ hash, raw, ids, nonce: tx.nonce } as any)
        this.nonce++
        this.receipts.set(hash, {
          transactionHash: hash,
          blockHash: '0x' + '22'.repeat(32),
          blockNumber: '0x101',
          transactionIndex: '0x0',
          from: '0x' + '00'.repeat(20),
          to: tx.to,
          cumulativeGasUsed: '0x30d40',
          gasUsed: '0x30d40',
          effectiveGasPrice: '0x5f5e100',
          status: this.opts.revertInteract ? '0x0' : '0x1',
          logs: [],
          logsBloom: '0x' + '00'.repeat(256),
          type: '0x2',
          contractAddress: null,
        })
        for (const id of ids) this.opts.lastInteracted = { ...(this.opts.lastInteracted ?? {}), [id]: Math.floor(Date.now() / 1000) }
        return ok(hash)
      }
      case 'eth_getTransactionReceipt':
        return ok(this.receipts.get(params[0]) ?? null)
      case 'eth_getTransactionByHash':
        return ok(this.receipts.has(params[0]) ? { hash: params[0], blockNumber: '0x101' } : null)
      default:
        return err('method not mocked: ' + method)
    }
  }
}

function encodeGotchi(tokenId: bigint, lastInteracted: bigint): Hex {
  // Return a tuple with dynamic fields. Easier: use a manual encoding via viem.
  return encodeAbiParameters(
    [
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
    [
      {
        tokenId,
        name: 'g',
        owner: '0x0000000000000000000000000000000000000001',
        randomNumber: 0n,
        status: 3n,
        numericTraits: [0, 0, 0, 0, 0, 0],
        modifiedNumericTraits: [0, 0, 0, 0, 0, 0],
        equippedWearables: Array(16).fill(0),
        collateral: '0x0000000000000000000000000000000000000000',
        escrow: '0x0000000000000000000000000000000000000000',
        stakedAmount: 0n,
        minimumStake: 0n,
        kinship: 100n,
        lastInteracted,
        experience: 0n,
        toNextLevel: 0n,
        usedSkillPoints: 0n,
        level: 1n,
        hauntId: 1n,
        baseRarityScore: 0n,
        modifiedRarityScore: 0n,
        locked: false,
        items: [],
      } as any,
    ]
  )
}
