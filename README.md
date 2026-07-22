# Aavegotchi Petter (Backend)

Node.js backend for automated Aavegotchi petting on Base. Uses in-memory storage. Pairs with **AavegotchiPetterUI** as the admin dashboard.

## Architecture

- **Aavegotchi-Petter** (this repo): Petting logic, REST API, cron, in-memory storage
- **AavegotchiPetterUI**: Nuxt admin dashboard (proxies to this API)
- **Storage**: Upstash KV (when configured) or in-memory + JSON file

## Prerequisites

- Node.js 20+

## Quick Start

```bash
# 1. Configure
cp .env.example .env
# Edit .env: PETTER_PRIVATE_KEY, REPORT_SECRET

# 2. Run
npm install
npm run build
npm start
```

Runs at http://localhost:3001

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `KV_REST_API_URL` + `KV_REST_API_TOKEN` | For AarcadeGh-t alignment | Upstash KV (same as AarcadeGh-t). When set, Petter shares delegated owners with aarcadeghst.com. |
| `PETTER_PRIVATE_KEY` | Yes | Wallet key (0x...) |
| `REPORT_SECRET` | Yes | API auth (X-Report-Secret) |
| `PETTER_ADDRESS` | Optional | Petter wallet address |
| `BASE_RPC_URL` | Optional | Base RPC (default: mainnet.base.org) |
| `PORT` | Optional | Server port (default: 3001) |
| `CRON_SCHEDULE` | Optional | Cron pattern (default: every hour) |

## API

All `/api/*` routes require `X-Report-Secret` header.

- `GET /health` – Health check (no auth)
- `GET /api/bot/status` – Bot state
- `POST /api/bot/start` | `stop` | `run` | `trigger`
- `GET /api/bot/logs` | `config` | `frequency`
- `POST /api/bot/frequency`
- `GET /api/delegation/owners` | `registered`
- `POST /api/delegation/register` | `unregister` | `clear-all`
- `GET /api/delegated-owners` – For AarcadeGh-t / external cron
- `GET /api/transactions` | `POST /api/transactions/clear`
- `GET /api/errors` | `POST /api/errors/clear`
- `GET /api/petter-balance`

## Docker (Petter + PetterUI)

Run the backend and Nuxt dashboard together:

```bash
cp .env.example .env
# Edit .env: PETTER_PRIVATE_KEY, PETTER_ADDRESS, REPORT_SECRET, ALLOWED_ADDRESS

docker compose up --build -d
```

- **Petter API**: http://localhost:3002 (`/health`)
- **PetterUI**: http://localhost:3000

PetterUI runs as a sidecar sharing the petter container network and calls the API at `http://127.0.0.1:3002`.

```bash
docker compose logs -f
docker compose down
```

## Deployment (PM2)

```bash
npm run build
pm2 start dist/index.js --name petter
pm2 save
pm2 startup
```

## Contract

- **Network**: Base Mainnet (Chain ID: 8453)
- **Diamond**: `0xA99c4B08201F2913Db8D28e71d020c4298F29dBF`
- **Function**: `interact(uint256[] calldata _tokenIds)`

## License

MIT
