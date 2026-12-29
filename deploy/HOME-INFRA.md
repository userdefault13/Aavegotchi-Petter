# Petter on home infra: store without Upstash, and fail-safes

## What changed

- Upstash KV is no longer used. The only key Petter kept there was `delegated:owners`.
  If that read failed, the code returned an empty list, so runs found nobody to pet.
- All state now lives in `data/petter-store.json` (override the directory with `PETTER_DATA_DIR`).
  That covers delegated owners, bot running state, petting interval, tx history, logs, errors,
  per-gotchi last-pet times, pending tx and health. Writes are atomic.
- On first start, if `data/petter-store.json` does not exist and `data/delegated-owners.json`
  does, the owners are imported from that file.
- `KV_REST_API_URL` and `KV_REST_API_TOKEN` are ignored. A warning is logged if they are set.
- `@upstash/redis` was removed.

## Data to carry over

The Upstash copy of `delegated:owners` can't be read anymore. Before or after deploy, compare
the owners Petter knows (`GET /api/delegated-owners` with `X-Report-Secret`) with the owners
registered on aarcadeghst.com. If any are missing, re-register them through the site or
`POST /api/delegation/register`. Registration checks the on-chain approval first.

## Health

`GET /health` (no auth) returns `status` (`ok`, `warning`, `degraded`), `lastSuccessfulPetAt`,
`lastSuccessfulRunAt`, `lastError`, `nextScheduledRunAt`, `pendingTx`, `delegatedOwners`,
`store.ok` and the wallet balance. It returns HTTP 503 when degraded: store unavailable,
no successful run within 2.5 schedule intervals while running, or 3+ failed runs in a row.

## Fail-safes

- Store outage: the run logs an error, records it, and is retried. It never treats the failure as "0 owners".
- Scheduler: ticks every minute, runs on `CRON_SCHEDULE`, and retries failed runs with backoff (2 min, doubling up to 30 min).
- Watchdog: if no run has succeeded within 2.5 schedule intervals, it logs an alert and starts a recovery run.
  If a run is stuck for more than 20 min, it exits so systemd restarts the process.
- RPC failover: `BASE_RPC_URLS`, then `BASE_RPC_URL`, then public Base RPCs, with timeouts and read retries.
- Transactions: the signed tx hash is saved before broadcast. Broadcast errors are classified
  (nonce too low, underpriced, already known, insufficient funds, transient). Fees are bumped on retry.
  A tx that isn't confirmed in time stays pending, and the next run checks it before sending anything new.
- Single-run lock: in-process plus a lock file, so overlapping cron, manual and watchdog runs can't double-send.
- Per-gotchi scheduling: only gotchis whose on-chain `lastInteracted` is older than the interval are petted,
  and gotchis we already petted this window are skipped. Owners who revoked approval are skipped.
- Graceful shutdown on SIGTERM/SIGINT: waits for an in-flight run (up to 60 s).
- Low-balance warning for the petting wallet (`LOW_BALANCE_WARN_ETH`, default 0.002 ETH).
- Structured JSON logs.
