# PINGU — Scheduled Multi-Channel Notification Fallback Engine

**PINGU** is a multi-tenant notification orchestration engine that schedules and delivers messages across **Email** (Resend), **SMS** (Twilio), and **WhatsApp** (Meta Cloud API) with deterministic retries, circuit breakers, and automated channel fallback.

---

## Why PINGU

Single-channel notification pipelines drop critical alerts when providers throttle, go down, or encounter invalid recipient endpoints. PINGU centralizes scheduling, delivery tracking, and failover:

- **One-Time & Recurring Scheduling:** Immediate dispatch, future `scheduled_at` delivery, TTL `expires_at` guards, timezone-aware quiet-hours deferral, and 5-field cron schedules (`DOM || DOW` Vixie semantics, Sunday `0`/`7`).
- **Multi-Channel Fallback Chains:** Configurable `FallbackPolicy` steps (e.g. `WhatsApp → SMS → Email` or `Email → SMS → WhatsApp`) with per-step retry budgets, jittered exponential backoff, and ACK timeouts.
- **Failure-Class-Aware Routing:**
  - `TRANSIENT` / `RATE_LIMITED` → retried on the same channel up to `max_retries` before advancing.
  - `PERMANENT_RECIPIENT` / `PERMANENT_CONTENT` → immediate fallback to the next channel.
  - `PROVIDER_OUTAGE` → bypassed automatically when the provider circuit breaker is `OPEN` (single-probe `HALF_OPEN` recovery).
  - `UNKNOWN` → pauses in `RECONCILIATION_REQUIRED` and auto-reconciles via provider status lookup (`getStatus()`) or operator `POST /v1/notifications/:id/reconcile`.
- **Security & Multi-Tenancy:**
  - Per-tenant Bearer API keys (`ADMIN`, `DEVELOPER`, `VIEWER`), key rotation/revocation, and sliding-window rate limiting.
  - AES-256-GCM encrypted per-tenant provider credentials (`src/security/cryptoVault.ts`).
  - Provider-bound inbound webhook verification (`Svix v1`, `X-Twilio-Signature`, `X-Hub-Signature-256`, `X-PINGU-Webhook-Signature`), `±300s` replay checks, and payload deduplication.
  - SSRF-validated outbound webhooks dispatched asynchronously outside job locks with `AbortSignal.timeout` and `X-PINGU-Signature: t=<unix>,v1=<hmac_sha256>` raw-body signing.
- **Operations Dashboard & Live Simulator:** React 19 + Vite 6 dashboard (`web/`) with analytics, circuit-breaker controls, template editor, audit log explorer, and a `MOCK`-only Live Fallback Simulator (Scenarios A–H).

---

## Architecture

```mermaid
flowchart LR
    Client["Client App / Dashboard"] -->|"Bearer API Key"| API["Fastify v5 API"]
    API --> DB[("SQLite (node:sqlite WAL)")]
    Scheduler["Scheduler & Recovery Loop"] -->|"Atomic Claims & Leases"| Engine["NotificationOrchestrator"]
    Engine -->|"Single-Probe Guard"| CB["ProviderCircuitBreaker"]
    Engine -->|"WhatsApp"| WA["MetaWhatsAppAdapter"]
    Engine -->|"SMS"| SMS["TwilioSmsAdapter"]
    Engine -->|"Email"| Email["ResendEmailAdapter"]
    WA & SMS & Email -->|"Signed Receipts"| Webhooks["Inbound Webhook Routes"]
    Webhooks -->|"Channel-Bound + Dedupe"| Engine
    Engine -->|"Async SSRF-Checked POST"| Outbound["Client Webhook Endpoint"]
```

---

## Repository Structure

```text
PINGU/
├── .github/workflows/
│   └── ci.yml                      # GitHub Actions verification pipeline
├── deploy/
│   ├── Caddyfile                   # Caddy HTTPS reverse-proxy template
│   └── nginx.conf                  # Nginx HTTPS reverse-proxy template
├── docs/                           # Architecture, PRD, DB, API, and provider specs
├── scripts/
│   ├── backup.mjs                  # Online SQLite VACUUM INTO + integrity_check backup script
│   ├── provision-tenant.ts         # CLI tenant + API key provisioning script
│   └── smoke-check.ts              # Production config & endpoint smoke-check script
├── src/
│   ├── adapters/                   # Channel adapters (MOCK | REAL | DISABLED)
│   │   ├── adapterUtils.ts         # Shared delegating base adapter & response helpers
│   │   ├── channelAdapters.ts      # Registry, simulated adapter, and message ID extraction
│   │   ├── providerConfig.ts       # Environment config & validation per channel
│   │   ├── resendAdapter.ts        # Resend Email adapter + Svix v1 verification
│   │   ├── twilioAdapter.ts        # Twilio SMS adapter + X-Twilio-Signature verification
│   │   └── whatsappAdapter.ts      # Meta WhatsApp Cloud API adapter + template param mapping
│   ├── api/                        # HTTP transport layer (Fastify v5)
│   │   ├── middleware/
│   │   │   └── auth.ts             # Bearer/X-API-Key auth, RBAC, and tenant rate limiter
│   │   ├── routes/
│   │   │   ├── authRoutes.ts       # /v1/auth/keys and /v1/tenant* endpoints
│   │   │   ├── notificationsRoutes.ts # /v1/notifications, /v1/policies, /v1/templates, /v1/schedules, /v1/logs, /v1/analytics
│   │   │   ├── providersRoutes.ts  # /v1/providers*, credentials, and /v1/simulator/*
│   │   │   └── webhooksRoutes.ts   # Public /v1/webhooks/inbound/:provider GET/POST handlers
│   │   └── server.ts               # Fastify app bootstrap, CORS, bounded preParsing, static serving
│   ├── db/                         # Persistence layer
│   │   ├── database.ts             # PinguDatabase repository, atomic claims, leases, analytics
│   │   └── schema.ts               # DDL & additive versioned SQLite migrations
│   ├── engine/                     # Core orchestration & scheduling
│   │   ├── circuitBreaker.ts       # Persistent circuit breaker (CLOSED / OPEN / HALF_OPEN)
│   │   ├── cron.ts                 # 5-field cron parser, feasibility check, quiet-hours solver
│   │   └── orchestrator.ts         # Job state machine, retries, ACK timeouts, outbound webhooks
│   ├── security/                   # Reusable security primitives
│   │   ├── cryptoVault.ts          # AES-256-GCM encryption for per-tenant provider secrets
│   │   ├── ssrf.ts                 # IPv4/IPv6 CIDR + DNS SSRF validator for outbound URLs
│   │   └── webhookAuth.ts          # Provider-bound inbound webhook signature verifier
│   ├── shared/                     # Cross-layer domain primitives (backend & frontend)
│   │   ├── errors.ts               # Typed HTTP/domain error classes
│   │   ├── template.ts             # Template placeholder extraction & interpolation
│   │   └── types.ts                # Shared domain interfaces & union types
│   └── server.ts                   # Runtime entrypoint & graceful SIGINT/SIGTERM shutdown
├── tests/                          # Backend & integration tests (node:test)
│   ├── pingu.test.ts               # Core engine, restart recovery, RBAC, and E2E flows
│   ├── providers.test.ts           # Resend, Twilio, and Meta WhatsApp adapter tests
│   ├── reliability.test.ts         # Cron, circuit breaker, quiet hours, analytics, simulator tests
│   └── security.test.ts            # Webhook signature bypass, SSRF, CORS, and IDOR regressions
├── web/                            # React 19 + Vite 6 operational dashboard
│   ├── public/                     # Static visual assets
│   ├── src/
│   │   ├── components/             # Reusable charts, badges, and UI primitives
│   │   ├── pages/                  # Dashboard, Notifications, Simulator, Policies, Templates, Providers, Logs, Settings
│   │   ├── App.tsx                 # Shell, hash routing, and polling coordinator
│   │   ├── api.ts                  # Typed API client sharing types from src/shared/types.ts
│   │   ├── main.tsx                # React entrypoint
│   │   └── styles.css              # Light/Dark themes & WCAG AA contrast tokens
│   ├── tests/app.test.tsx          # Vitest + React Testing Library UI tests
│   ├── tsconfig.json
│   ├── vite.config.ts
│   └── vitest.config.ts
├── .env.example                    # Environment template (MOCK defaults, safe placeholders)
├── Dockerfile                      # Multi-stage production container build
├── docker-compose.yml              # Hardened Compose stack with persistent volumes
├── MEMORY.md                       # Architectural decisions, conventions, and gotchas
├── package.json
└── tsconfig.json
```

---

## Quick Start

### Prerequisites
- **Node.js `v22+` / `v26+`** (tested on `v26.13.1`; uses built-in `node:sqlite` and `node:test`)
- **npm**

### 1. Configure Environment
Copy [.env.example](./.env.example) to `.env` when customizing settings. By default, all channels run in `MOCK` mode (`PINGU_EMAIL_MODE=MOCK`, `PINGU_SMS_MODE=MOCK`, `PINGU_WHATSAPP_MODE=MOCK`), so no paid provider keys are required locally.

See [docs/PROVIDER_INTEGRATIONS.md](./docs/PROVIDER_INTEGRATIONS.md) to configure **Resend**, **Twilio**, or **Meta WhatsApp Cloud API** in `REAL` mode.

### 2. Install & Build
```bash
npm install
npm run build
```

### 3. Run Locally
- **Single-server mode (API + built dashboard on `http://localhost:3000`):**
  ```bash
  npm start
  ```
  *(Use `npm run dev` for watch mode during backend development.)*

- **Split API + Vite HMR dev mode:**
  ```bash
  # Terminal 1 — Fastify API (:3000)
  npm run dev:api

  # Terminal 2 — Vite React UI (:5173, proxies /v1 and /health to :3000)
  npm run dev:web
  ```

### 4. Docker Compose & Backups
```bash
# Build and start hardened container stack (works with or without .env)
docker compose up --build -d

# Create an online SQLite backup (WAL-safe VACUUM INTO + PRAGMA integrity_check)
npm run db:backup

# Provision a new tenant & initial ADMIN API key
npm run tenant:create -- --name "Acme Corp" --role ADMIN

# Run production pre-flight configuration & health check
npm run smoke:check -- --url http://127.0.0.1:3000
```

---

## Verification & Testing

```bash
npm run typecheck                       # Backend + test TypeScript check (strict + noUncheckedIndexedAccess)
npx tsc -p web/tsconfig.json --noEmit   # Frontend TypeScript check
npm test                                # Backend & E2E integration suites (node --test)
npm run test:web                        # Frontend component tests (Vitest + Testing Library)
```

---

## Testing Fallback Scenarios Locally

All `/v1/*` management endpoints require a Bearer API key (seeded dev key in non-production: `pingu_dev_key`).

- **Live Simulator:** Open **Simulator** in the dashboard (or `POST /v1/simulator/run`) to run Scenarios A–H across the real orchestrator in `MOCK` mode.
- **Fault Injection:** Call `POST /v1/providers/:providerId/simulate` with `NORMAL`, `TRANSIENT_ERROR`, `PROVIDER_OUTAGE`, `PERMANENT_ERROR`, `ASYNC_TIMEOUT`, or `UNCERTAIN_TIMEOUT`.
- **Deterministic Recipient Rules (MOCK mode):**
  - `+919876540001` or `nowhatsapp` → triggers WhatsApp `131026` permanent error → immediate fallback to SMS.
  - `retry.*@example.com` → fails transiently on attempt #1 and succeeds on attempt #2.
  - `+919876540003` or `async` → returns `ACCEPTED_ASYNC` (`AWAITING_ACK`) until inbound webhook or `ack_timeout_sec`.
  - `+919876540004` or `uncertain` → triggers `UNKNOWN` timeout → pauses in `RECONCILIATION_REQUIRED`.
  - `bounce@example.com` / `+919876540002` → permanent delivery failure.

---

## Documentation Index

| Document | Description |
| :--- | :--- |
| [MEMORY.md](./MEMORY.md) | Architectural decisions, conventions, migrations, and operational gotchas |
| [docs/API_SPEC.md](./docs/API_SPEC.md) | REST endpoints, request/response schemas, and webhook signing specification |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | System architecture, component responsibilities, and state transitions |
| [docs/DATABASE_SCHEMA.md](./docs/DATABASE_SCHEMA.md) | Relational schema, indexes, and retention model |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Docker, HTTPS webhooks, SQLite backups, and production hardening |
| [docs/FALLBACK_ENGINE_SPEC.md](./docs/FALLBACK_ENGINE_SPEC.md) | Failure taxonomy, retry backoff rules, and fallback state machine |
| [docs/PROVIDER_INTEGRATIONS.md](./docs/PROVIDER_INTEGRATIONS.md) | Resend, Twilio, and Meta WhatsApp configuration and signature verification |
| [docs/PRD.md](./docs/PRD.md) | Product requirements, personas, and KPIs |
