# Project Memory (`MEMORY.md`)

This file preserves architectural decisions, conventions, engine behavior, and operational context for the **PINGU** (**Scheduled Multi-Channel Notification Fallback Engine**) codebase and AI coding assistants.

---

## 1. Core Architectural Decisions

- **Runtime & Language**: Node.js (`v26+`) running native TypeScript (`--experimental-strip-types`). Keep `verbatimModuleSyntax: true`, `noUncheckedIndexedAccess: true`, explicit `.ts` extensions on relative imports, and avoid TypeScript `enum` or constructor parameter properties. Shared types, domain errors, and template helpers live in `src/shared/` (`types.ts`, `errors.ts`, `template.ts`).
- **Backend API**: Fastify v5 (`src/api/server.ts`, auth middleware in `src/api/middleware/auth.ts`, route modules in `src/api/routes/*`, entrypoint `src/server.ts`) with `@fastify/cors` (allowlist via `PINGU_CORS_ORIGINS`, disabled by default in production) and `@fastify/static` (serves `dist/web` when built).
- **Persistence**: Built-in `node:sqlite` (`DatabaseSync` in WAL mode with `PRAGMA busy_timeout = 5000` and foreign keys enabled) via `PinguDatabase` (`src/db/database.ts`) and schema/migrations in `src/db/schema.ts`. Using `node:sqlite` avoids native C++ `node-gyp` dependencies while preserving the relational schema documented in `docs/DATABASE_SCHEMA.md`.
  - Additive versioned migrations (`schema_migrations`) extend `notification_jobs` with `next_retry_at`, `ack_deadline_at`, `last_error`, `lease_owner`, `lease_expires_at`, `is_simulator`, and `updated_at`, add `provider_health`, `webhook_events`, and `api_keys` tables, rotate legacy demo webhook secrets, and enforce `UNIQUE(job_id, step_order, attempt_number)` on `delivery_attempts` safely without destroying existing data.
  - Default runtime DB: `data/pingu.db` (configurable via `PINGU_DB_PATH`).
  - Tests use `:memory:` (or temp SQLite files for restart-recovery tests).
- **Frontend Dashboard**: React 19 + Vite 6 (`web/src/App.tsx`, `web/src/api.ts`, `web/src/pages/*`, `web/src/components/UiPrimitives.tsx`, `web/vite.config.ts`). Multi-page SaaS UI with Dark Navy & Light themes, responsive sidebar, custom SVG charts driven by `/v1/analytics/summary`, policy & template builders, provider health/simulation, logs, and API key management. In development (`vite`), `/v1` and `/health` proxy to `http://localhost:3000`.

---

## 2. Engine Behavior & Conventions (`src/engine/`, `src/adapters/`)

- **Per-Job Concurrency Guard, Leases & Startup Recovery**: `NotificationOrchestrator` (`src/engine/orchestrator.ts`) serializes every state transition per `jobId` via `withJobLease` (in-process lock + SQLite `claimJobLease` / `releaseJobLease` with `lease_expires_at`), uses atomic `claimDueJobs` and `claimDueRecurringSchedules` (`cron:<scheduleId>:<slotRunAt>` idempotency), and runs `recoverPendingJobs()` on `start()` to resume `QUEUED`, `DISPATCHING` (with expired lease), `RETRY_WAIT`, `AWAITING_ACK`, and expired `SCHEDULED` jobs.
- **Failure Taxonomy & Uncertain Outcomes**:
  - `TRANSIENT` / `RATE_LIMITED`: Retried on the same channel using jittered exponential backoff (`base_delay_sec`, `max_backoff_sec`) up to `max_retries`, then falls back.
  - `PERMANENT_RECIPIENT` / `PERMANENT_CONTENT`: Skips remaining retries and immediately advances to the next fallback channel.
  - `PROVIDER_OUTAGE`: Triggered when `ProviderCircuitBreaker.isOpen()` is `true`; bypasses the channel with a `SKIPPED` (`CIRCUIT_OPEN`) attempt.
  - `UNKNOWN`: Pauses the job in `RECONCILIATION_REQUIRED` (`attempt.status = 'UNKNOWN'`) instead of risking duplicate delivery; resolvable via `POST /v1/notifications/:id/reconcile`.
- **Persistent Circuit Breaker (`src/engine/circuitBreaker.ts`)**: Persists `CLOSED`/`OPEN`/`HALF_OPEN` state, `consecutive_failures`, `opened_at`, `outcomes`, and `simulation_mode` to `provider_health` in SQLite so state survives restarts. Defaults `failureThresholdCount = 5`, `errorRateThreshold = 0.6`, `windowSize = 10`, `cooldownMs = 30_000`. Only infrastructure failures (`TRANSIENT`, `PROVIDER_OUTAGE`, `RATE_LIMITED`) count toward tripping the breaker.
- **Security (`src/security/*`, `src/api/middleware/auth.ts`, `src/api/server.ts`)**:
  - All `/v1/*` routes (except `/v1/webhooks/inbound/:provider`) require `Authorization: Bearer <API_KEY>` (or `X-API-Key`) validated against SHA-256 `api_keys.key_hash` with `ADMIN`, `DEVELOPER`, and `VIEWER` RBAC roles and strict tenant isolation (`request.auth.tenantId`).
  - Default seeded dev key: `pingu_dev_key` (`ADMIN`, `ten_default_pingu`, rejected in `NODE_ENV=production` unless `PINGU_ALLOW_DEV_KEY=true`); frontend `web/src/api.ts` falls back to `'pingu_dev_key'` only in `DEV` mode.
  - Per-tenant sliding-window rate limiter (`TenantRateLimiter`, default `600` req/min via `PINGU_RATE_LIMIT_MAX`) and `256 KB` bounded `preParsing` / Fastify `bodyLimit`.
  - Inbound webhooks bind `:provider` to the matched attempt channel, fail closed in `REAL` mode and `production`, and verify provider-native signatures (`Svix v1`, `X-Twilio-Signature`, `X-Hub-Signature-256`) or `X-PINGU-Webhook-Signature` (`crypto.timingSafeEqual` + `±300s` replay checks).
  - Outbound client webhooks validate targets against SSRF (private/reserved IPv4/IPv6 + DNS resolution), dispatch asynchronously outside job locks with `AbortSignal.timeout`, and sign `t.<rawBody>` via `X-PINGU-Signature: t=<unix>,v1=<hmac_sha256>`.
- **Duplicate Webhook Protection**: Inbound webhooks are deduplicated via `webhook_events` (`UNIQUE(provider_name, external_event_id)`).
- **Channel Adapters (`src/adapters/`)**:
  - `ChannelAdapter` supports three explicit execution modes (`MOCK` | `REAL` | `DISABLED`) via `PINGU_EMAIL_MODE`, `PINGU_SMS_MODE`, `PINGU_WHATSAPP_MODE` (`src/adapters/providerConfig.ts`). `REAL` never silently falls back to `MOCK`.
  - **Email:** `ResendEmailAdapter` (`src/adapters/resendAdapter.ts`) calling Resend REST API + Svix HMAC-SHA256 webhook verification.
  - **SMS:** `TwilioSmsAdapter` (`src/adapters/twilioAdapter.ts`) calling Twilio Messages REST API + `X-Twilio-Signature` HMAC-SHA1 & `application/x-www-form-urlencoded` parsing.
  - **WhatsApp:** `WhatsAppRouterAdapter` (`src/adapters/channelAdapters.ts`) routes to `MetaWhatsAppAdapter` (`src/adapters/whatsappAdapter.ts`, Meta Graph API v21.0 + `X-Hub-Signature-256` & `hub.challenge`) by default (`PINGU_WHATSAPP_PROVIDER=meta`), or `TwilioWhatsAppAdapter` (`src/adapters/twilioAdapter.ts`, `whatsapp:`-prefixed Twilio Messages API + `X-Twilio-Signature` via `/v1/webhooks/inbound/twilio_wa`) when `PINGU_WHATSAPP_PROVIDER=twilio`.
  - Raw request bodies are preserved in `request.rawBody` for `/v1/webhooks/inbound/*` (`src/api/server.ts`) and `extractProviderMessageId` correlates native Resend, Twilio, and Meta IDs.
- **Simulation & Fault-Injection Hooks (`src/adapters/channelAdapters.ts`)**:
  - Provider simulation modes via `POST /v1/providers/:providerId/simulate`: `NORMAL`, `TRANSIENT_ERROR`, `PROVIDER_OUTAGE`, `PERMANENT_ERROR`, `ASYNC_TIMEOUT`, `UNCERTAIN_TIMEOUT`.
  - Deterministic contact-pattern rules for repeatable tests/demos:
    - `*nowhatsapp*`, `*0001`, or WhatsApp ending in `1111` → `131026` (`PERMANENT_RECIPIENT`).
    - `*bounce*` or `*0002` → `550_5_1_1` / `CARRIER_UNREACHABLE` (`PERMANENT_RECIPIENT`).
    - `*retry*` on `attemptNumber === 1` → `503_TIMEOUT` (`TRANSIENT`).
    - `*async*` or `*0003` → `ACCEPTED_ASYNC` (waits for inbound webhook or `ack_timeout_sec`).
- **Lifecycle Guards**:
  - `idempotency_key` unique index `(tenant_id, idempotency_key)` prevents duplicate job creation (`200` on replay).
  - `expires_at` transitions overdue jobs to `EXPIRED` instead of delivering stale alerts.
  - `respect_quiet_hours` defers non-`CRITICAL` jobs outside `08:00–21:00` in the recipient's timezone.
  - Late-delivery guard: if a `delivered` webhook arrives after another channel already succeeded, the attempt is marked `LATE_DELIVERED` without overwriting `delivered_channel`.

---

## 3. Seeded Defaults (`src/db/database.ts`)

- **Default Tenant**: `ten_default_pingu`
- **Providers**: `prv_meta_wa` (`whatsapp` / `meta_wa`), `prv_twilio_sms` (`sms` / `twilio`), `prv_aws_ses` (`email` / `aws_ses`)
- **Policies**:
  - `pol_emergency_alert` (`CRITICAL`, `whatsapp → sms → email`)
  - `pol_payment_alert` (`HIGH`, `whatsapp → sms → email`)
  - `pol_appointment_reminder` (`NORMAL`, `email → sms → whatsapp`, quiet hours enabled)
- **Templates**: `tpl_payment_alert`, `tpl_appointment_reminder`, `tpl_emergency_notice`

---

## 4. Development, Testing & Gotchas

- **Verification Commands**:
  - `npm run typecheck` (`tsc --noEmit` for backend + tests)
  - `npx tsc -p web/tsconfig.json --noEmit` (typecheck React frontend)
  - `npm run build` (runs `tsc --noEmit && vite build --config web/vite.config.ts`)
  - `npm test` (`node --test tests/*.test.ts`, uses `Fastify.inject()` and `timeScaleMs` for sub-second retry/ACK-timeout verification)
  - `npm run test:web` (`vitest run --config web/vitest.config.ts`, React Testing Library + `jsdom` component tests)
  - `npm run test:e2e` (`node scripts/e2e-browser.mjs`, zero-dependency real headless Chromium CDP E2E & responsive QA against built `dist/web`, optional `--screenshots-dir`)
- **Live Fallback Simulator (`/v1/simulator/*`, `web/src/pages/SimulatorPage.tsx`)**:
  - Uses the real `NotificationOrchestrator` and `pol_sim_email_sms_wa` (`Email → SMS → WhatsApp`) with `metadata.is_simulator = true`.
  - Rejects `POST /v1/simulator/run` and `POST /v1/providers/:providerId/simulate` with `409` if any targeted channel is configured in `REAL` mode.
- **Encrypted Per-Tenant Provider Credentials & Auto-Reconciliation**:
  - Migration v4 (`encrypted_provider_credentials`) adds `credentials_enc` and `credentials_updated_at` to `provider_configs`.
  - `src/security/cryptoVault.ts` encrypts/decrypts JSON credential blobs using AES-256-GCM (`PINGU_ENCRYPTION_KEY`; fails closed in `NODE_ENV=production` if unset/weak).
  - Outbound client webhooks retry up to 3 times with backoff outside job locks, record outcomes in `outbound_webhook_deliveries` (`GET /v1/tenant/webhook/deliveries`), and support secret rotation via `POST /v1/tenant/webhook/rotate-secret`.
  - Observability & bootstrap: `GET /metrics` exposes Prometheus metrics (optionally protected by `PINGU_METRICS_TOKEN`); `POST /v1/admin/tenants` (gated by `PINGU_BOOTSTRAP_TOKEN`) and `scripts/provision-tenant.ts` provision tenants with seeded providers.
  - Admin-only `PUT /v1/providers/:providerId/credentials` and `DELETE /v1/providers/:providerId/credentials` store/clear tenant credentials; `GET /v1/providers/health` exposes only `has_tenant_credentials` and `configured`, never plaintext secrets.
  - `ResendEmailAdapter` and `TwilioSmsAdapter` implement `getStatus()` for `RECONCILIATION_REQUIRED` jobs; `NotificationOrchestrator.reconcilePendingJobs()` runs on each `tickScheduler()` cycle to automatically resolve uncertain deliveries when `provider_msg_id` is available.
- **JSDoc + Cron Gotcha**: Never write `*/` (such as `*/step` or `*/5`) inside `/** ... */` block comments in `.ts` files—TypeScript parses `*/` as the end of the comment block.
- **Gitignore**: `node_modules/`, `dist/`, `data/`, `*.db*`, and `.env` are gitignored.

---

## 5. Next Steps / Production Hardening

1. Migrate storage and queuing from `node:sqlite` + in-memory timers to PostgreSQL + Redis/BullMQ for multi-instance horizontal scaling.
