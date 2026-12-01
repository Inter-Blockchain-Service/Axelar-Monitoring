# Axelar Validator Monitoring Dashboard

Real-time monitoring application for Axelar validators built with Next.js and Socket.io.

## Features

- Real-time WebSocket connection to a Tendermint node
- Monitoring of signed, missed, and proposed blocks
- Detailed statistics on signing performance for vald and ampd
- Alerting on Discord and/or Telegram
- Postgres persistence (survives backend restarts)
- Docker Compose deployment (frontend + backend + Postgres)

## Prerequisites

- Docker + Docker Compose (recommended for production)
- Or Node.js 18+ for local development
- An Axelar node with RPC API enabled

## Configuration

```bash
cp env.example .env
nano .env
```

Important variables:

- Validator / RPC / alert settings (see `env.example`)
- `NEXT_PUBLIC_SERVER_URL` — URL the **browser** uses to reach the backend (e.g. `http://YOUR_SERVER_IP:3001`)
- `DATABASE_URL` — Postgres connection string (Compose overrides this for the backend service)
- `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` — database credentials for Compose

## Production (Docker Compose)

```bash
cp env.example .env
# Edit .env — set validator addresses, RPC, NEXT_PUBLIC_SERVER_URL, Discord/Telegram, etc.

docker compose up -d --build
```

Services:

| Service   | Port (default) | Role                          |
|-----------|----------------|-------------------------------|
| frontend  | 3002           | Next.js dashboard             |
| backend   | 3001           | Socket.io + alerts + API      |
| postgres  | internal       | Snapshots (volume `pgdata`)   |

Dashboard: `http://YOUR_SERVER_IP:3002`

Useful commands:

```bash
docker compose logs -f backend
docker compose restart backend
docker compose down          # keeps Postgres data
docker compose down -v       # deletes Postgres volume
```

## Development (without Docker)

```bash
npm install
cp env.example .env
# Optional: point DATABASE_URL at a local Postgres, or leave empty to disable persistence
npm run dev
```

- Frontend: http://localhost:3002
- Backend: http://localhost:3001

## Persistence

The backend stores JSONB snapshots in Postgres (`app_snapshots`):

- block `signStatus` history
- EVM / AMPD votes and signings
- latched alert state

Saves are debounced (~1s) on updates, flushed every 30s, and on shutdown (`SIGTERM`/`SIGINT`).

## Security

This application is designed for internal/private use. If you expose it on the Internet, please implement additional security measures (authentication, HTTPS, etc.).

## Todo

- External RPC monitoring
- Alert grace period after restart
