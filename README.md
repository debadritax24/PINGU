# PINGU — Scheduled Multi-Channel Notification Fallback Engine

> **Core Objective:** Minimize notification delivery failures through automated scheduling, multi-channel communication (Email, SMS, WhatsApp), intelligent failure detection, managed retries, and predefined fallback mechanisms.

---

## 1. Problem Statement

In today's digital ecosystem, businesses and organizations rely heavily on notifications to communicate critical information such as appointment reminders, payment alerts, event updates, and emergency announcements. However, notifications sent through a single communication channel frequently fail due to:

- Transient network issues or timeouts
- Third-party provider downtime or rate-limiting
- Invalid, unreachable, or unverified recipient contact details
- Carrier/platform delivery restrictions (e.g., DND filters, spam blocks, unapproved templates)

Without an automated mechanism to detect delivery failures and seamlessly switch to alternative communication channels, organizations suffer from missed messages, delayed communication, and poor user experience.

**PINGU** solves this by acting as a centralized, resilient notification orchestration layer that schedules messages, dispatches them across prioritized channels (**Email**, **SMS**, **WhatsApp**), monitors delivery outcomes in real time, performs bounded retries on transient errors, and automatically falls back to alternative channels when delivery cannot be guaranteed.

---

## 2. Key Capabilities

- **Scheduled & Immediate Dispatch:** One-time future scheduling, 5-field cron recurring schedules (timezone-aware), and immediate dispatch.
- **Multi-Channel Delivery:** Unified `ChannelAdapter` interface supporting **WhatsApp**, **SMS**, and **Email**.
- **Predefined & Custom Fallback Chains:** Configurable channel priority sequences (e.g., `WhatsApp → SMS → Email` for payment/emergency alerts, or `Email → SMS → WhatsApp` for appointment reminders).
- **Intelligent Failure Detection:** Distinguishes *permanent errors* (invalid address, opt-out, WhatsApp `131026` — immediate fallback) from *transient errors* (HTTP `429`/`503`, timeouts — jittered exponential backoff retries before fallback) and asynchronous delivery failures/ACK timeouts.
- **Provider Circuit Breakers & Fault Injection:** Tracks sliding-window/consecutive failures per provider (`CLOSED` / `OPEN` / `HALF_OPEN`) and includes live fault-injection controls in the dashboard.
- **Full Auditability & Delivery Logs:** Immutable `delivery_logs` timeline and `delivery_attempts` tracking every state transition, provider response, latency, and fallback event.
- **Idempotency & Race Guards:** Deduplicates client requests via `Idempotency-Key`, enforces `expires_at` & quiet-hours guards, and handles late delivery webhooks cleanly via per-job locking.

---

## 3. Quick Start (Local MVP)

### Prerequisites
- **Node.js `v22+` / `v26+`** (tested on `v26.13.1`, uses built-in `node:sqlite` and `node:test`)
- **npm**

### Environment Configuration
Copy [.env.example](./.env.example) to `.env` (or export variables in your shell). By default, all channels run in `MOCK` mode (`PINGU_EMAIL_MODE=MOCK`, `PINGU_SMS_MODE=MOCK`, `PINGU_WHATSAPP_MODE=MOCK`) so no paid provider credentials are required for local testing. See [docs/PROVIDER_INTEGRATIONS.md](./docs/PROVIDER_INTEGRATIONS.md) for configuring **Resend**, **Twilio**, and **Meta WhatsApp Cloud API** in `REAL` mode.

### Install & Build
```bash
npm install
npm run build
```

### Run the Application
- **Single-server mode (API + built React dashboard on `http://localhost:3000`):**
  ```bash
  npm start
  ```
  *(Use `npm run dev` for watch mode during backend development.)*

- **Separate API + Vite HMR dev servers:**
  ```bash
  # Terminal 1 (API on :3000)
  npm run dev:api

  # Terminal 2 (Vite React UI on :5173, proxying /v1 & /health to :3000)
  npm run dev:web
  ```

### Type-Check & Run Automated Tests
```bash
npm run typecheck
npx tsc -p web/tsconfig.json --noEmit
npm test
npm run test:web
```

---

## 4. Repository Structure

```text
PINGU/
├── docs/                       # Product, architecture, DB, API, and fallback specs
├── src/
│   ├── adapters/
│   │   └── channelAdapters.ts  # WhatsApp, SMS, and Email adapters + webhook parsers
│   ├── api/
│   │   └── server.ts           # Fastify v5 REST API, webhook endpoints, static serving
│   ├── db/
│   │   └── database.ts         # SQLite (node:sqlite) schema, queries, and default seeds
│   ├── engine/
│   │   ├── circuitBreaker.ts   # Provider circuit breaker + simulation mode controls
│   │   ├── cron.ts             # 5-field cron parser and timezone-aware next-run solver
│   │   └── orchestrator.ts     # Scheduler, retry/ACK timers, fallback state machine
│   ├── server.ts               # Server entrypoint
│   └── types.ts                # Shared domain types
├── web/                        # React 19 + Vite 6 operational dashboard
├── tests/
│   └── pingu.test.ts           # Integration tests covering retry, fallback, webhooks, cron
├── MEMORY.md                   # Architectural decisions, conventions, and context
└── README.md
```

---

## 5. Testing Fallback Scenarios Live

You can test end-to-end fallback behavior directly from the dashboard (`http://localhost:3000`) or via `POST /v1/notifications`:

1. **Provider Fault Injection:** Set `whatsapp (meta_wa)` to `PROVIDER_OUTAGE`, `TRANSIENT_ERROR`, `PERMANENT_ERROR`, or `ASYNC_TIMEOUT` in the dashboard's **Channel Providers & Circuit Breakers** panel.
2. **Deterministic Recipient Patterns:**
   - `+919876540001` (or `nowhatsapp`) → triggers WhatsApp `131026` permanent failure and immediate fallback to SMS.
   - `retry.*@example.com` → fails transiently on attempt #1 and succeeds on attempt #2.
   - `+919876540003` → returns `ACCEPTED_ASYNC` (`AWAITING_ACK`) so you can simulate an inbound `delivered` or `failed` webhook from the Job Inspector or wait for `ack_timeout_sec` fallback.
   - `bounce@example.com` / `+919876540002` → triggers permanent failure across channels.

---

## 6. Documentation Index

| Document | Purpose | Link |
| :--- | :--- | :--- |
| **Project Memory** | Architectural decisions, conventions, seed IDs, and gotchas | [MEMORY.md](./MEMORY.md) |
| **Deployment Guide** | Docker Compose, HTTPS webhooks, SQLite backups, and scaling | [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) |
| **Provider Integrations** | Resend, Twilio, Meta WhatsApp setup, modes, and webhook verification | [docs/PROVIDER_INTEGRATIONS.md](./docs/PROVIDER_INTEGRATIONS.md) |
| **Product Requirements (PRD)** | Personas, user stories, functional & non-functional requirements, KPIs | [docs/PRD.md](./docs/PRD.md) |
| **System Architecture** | High-level architecture, component design, state machine, sequence flows | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| **Fallback & Retry Engine Spec** | Failure taxonomy, retry matrix, fallback algorithm, channel rules, edge cases | [docs/FALLBACK_ENGINE_SPEC.md](./docs/FALLBACK_ENGINE_SPEC.md) |
| **Database Schema** | ER diagram, relational tables, indexing strategy, retention rules | [docs/DATABASE_SCHEMA.md](./docs/DATABASE_SCHEMA.md) |
| **API & Webhook Specification** | REST endpoints, request/response schemas, provider callback handling | [docs/API_SPEC.md](./docs/API_SPEC.md) |

---

## 7. High-Level Flow

```mermaid
flowchart LR
    Client["Client App / Admin UI"] -->|"Schedule / Send"| API["PINGU Fastify API"]
    API --> DB[("SQLite / PostgreSQL")]
    Scheduler["Scheduler Poller"] -->|"Due / Cron Jobs"| Engine["Fallback & Retry Orchestrator"]
    Engine -->|"Check Health"| CB["Circuit Breaker"]
    Engine -->|"Primary Channel"| WA["WhatsApp Adapter"]
    Engine -->|"Fallback 1"| SMS["SMS Adapter"]
    Engine -->|"Fallback 2"| Email["Email Adapter"]
    WA & SMS & Email -->|"Delivery / Bounce Webhooks"| Ingestor["Inbound Webhook Ingestor"]
    Ingestor -->|"Success / Fail"| Engine
    Engine -->|"Audit Trail"| Logs[("Delivery Logs")]
```

---

## 8. Technology Stack

- **Current MVP Stack:**
  - **Runtime & Language:** Node.js (`v26`) + TypeScript (`--experimental-strip-types`)
  - **Backend API:** Fastify v5 (`@fastify/cors`, `@fastify/static`)
  - **Persistence:** SQLite via built-in `node:sqlite` (`DatabaseSync` in WAL mode)
  - **Frontend Dashboard:** React 19 + Vite 6
  - **Tests:** Built-in `node:test` + `Fastify.inject()`
- **Production Scale-Out Path (per `docs/`):**
  - **Primary Database:** PostgreSQL 15+ (monthly partitioned `delivery_logs` and `delivery_attempts`)
  - **Queue & Distributed Locks:** Redis + BullMQ / Temporal
  - **Channel Providers:** AWS SES / SendGrid (Email), Twilio / AWS SNS (SMS), Meta WhatsApp Cloud API (WhatsApp)
