# Production Deployment & Operations Guide — PINGU

This guide covers deploying PINGU as a single-node persistent service (Fastify + React + SQLite WAL) and outlines when to scale out to PostgreSQL + Redis/BullMQ.

---

## 1. Environment Configuration

Copy [.env.example](../.env.example) to `.env` and configure production values:

- `NODE_ENV=production` (automatically disables `pingu_dev_key` unless `PINGU_ALLOW_DEV_KEY=true`).
- `PORT=3000`, `HOST=0.0.0.0`
- `PINGU_DB_PATH=/app/data/pingu.db` (must point to a **persistent disk/volume**—never an ephemeral container filesystem).
- `PINGU_PUBLIC_URL=https://notifications.yourdomain.com` (used for Twilio `StatusCallback` URLs).
- Set channel modes to `REAL` only when valid credentials are present:
  - `PINGU_EMAIL_MODE=REAL` (`RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `RESEND_WEBHOOK_SECRET`)
  - `PINGU_SMS_MODE=REAL` (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`)
  - `PINGU_WHATSAPP_MODE=REAL` (`META_WA_ACCESS_TOKEN`, `META_WA_PHONE_NUMBER_ID`, `META_WA_APP_SECRET`, `META_WA_VERIFY_TOKEN`)

---

## 2. Provisioning a Production Admin API Key

Because `pingu_dev_key` is rejected in `NODE_ENV=production`, provision your first production key before disabling dev access (or run a one-off Node command against `PinguDatabase` in `/app/data/pingu.db`):

```bash
node -e "import('./src/db/database.ts').then(({ PinguDatabase, DEFAULT_TENANT_ID }) => { const db = new PinguDatabase(process.env.PINGU_DB_PATH); console.log(db.createApiKey({ tenant_id: DEFAULT_TENANT_ID, name: 'Prod Admin', role: 'ADMIN' })); db.close(); })"
```

Store the returned plaintext `pingu_...` token in your secrets manager and revoke/rotate keys via `/v1/auth/keys`.

---

## 3. Running with Docker Compose

```bash
docker compose up -d --build
```

- Data persists in the `pingu_data` volume (`/app/data/pingu.db`).
- Health & readiness probes:
  - **Liveness:** `GET /health` → `200 { status: "ok", uptime_sec, timestamp }`
  - **Readiness:** `GET /ready` → `200 { status: "ready" }` (verifies SQLite `SELECT 1`, returns `503` if unavailable).
- Graceful shutdown: `SIGINT` / `SIGTERM` calls `app.close()`, stopping new requests, draining in-flight job locks, and closing SQLite cleanly.

---

## 4. HTTPS & Provider Webhooks (Reverse Proxy)

Place PINGU behind an HTTPS-terminating reverse proxy (e.g., Caddy or Nginx) with `X-Forwarded-Proto: https` and `Host` headers preserved (required for Twilio `X-Twilio-Signature` validation):

- **Resend Webhook URL:** `https://notifications.yourdomain.com/v1/webhooks/inbound/resend`
- **Twilio StatusCallback URL:** `https://notifications.yourdomain.com/v1/webhooks/inbound/twilio`
- **Meta WhatsApp Webhook URL:** `https://notifications.yourdomain.com/v1/webhooks/inbound/meta_wa` (supports both `GET` `hub.challenge` verification and `POST` `X-Hub-Signature-256` events)

---

## 5. Online SQLite Backups & Restore

Run an online hot backup (safe while WAL mode is active via `VACUUM INTO`):

```bash
npm run db:backup
```

- Snapshots are written to `PINGU_BACKUP_DIR` (`./backups/pingu-<timestamp>.db`), retaining the latest `PINGU_BACKUP_RETAIN` (default `7`) files.
- **Restore:** Stop the PINGU service, copy the chosen snapshot over `PINGU_DB_PATH` (removing any stale `-wal`/`-shm` files), and restart PINGU. `recoverPendingJobs()` automatically resumes any in-flight `RETRY_WAIT` or `AWAITING_ACK` jobs.

---

## 6. Scaling Beyond Single-Node SQLite

The current SQLite + in-process orchestrator architecture handles single-node deployments cleanly. Evaluate migrating to **PostgreSQL + Redis/BullMQ** (see [ARCHITECTURE.md](./ARCHITECTURE.md)) when you require:
1. Multi-instance horizontal API/worker scaling across separate containers or hosts.
2. High-throughput sustained burst rates (`> 1,000 notifications/minute`) where SQLite write-locking becomes a bottleneck.
3. Shared cross-process `ProviderCircuitBreaker` and `TenantRateLimiter` state.
