# System Architecture — PINGU

**Project:** PINGU — Scheduled Multi-Channel Notification Fallback Engine  
**Version:** 1.0  

> **Implementation Note (Current Single-Node Runtime vs. Scale-Out Target):**  
> This document outlines PINGU's long-term horizontally scalable architecture (**PostgreSQL + Redis/BullMQ**). The **current implemented runtime** preserves the same component boundaries, state machine, and adapter contracts as a modular monolith using **Fastify 5 + React 19/Vite 6 + `node:sqlite` (WAL mode) + persistent in-process scheduler/leases + SQLite-backed circuit breaker** (`src/api/`, `src/engine/`, `src/db/`, `src/adapters/`). See [DEPLOYMENT.md](./DEPLOYMENT.md) for when to migrate to PostgreSQL + Redis/BullMQ.

---

## 1. Architectural Overview

PINGU follows an **event-driven, queue-backed microservice / modular-monolith architecture**. Scheduling, dispatch orchestration, channel delivery, and asynchronous receipt ingestion are decoupled via persistent state in PostgreSQL and delayed job queues in Redis. This separation ensures that:
- High-latency third-party provider calls never block API intake.
- Scheduled jobs survive worker restarts.
- Asynchronous webhooks (e.g., SMS carrier failures, email bounces) seamlessly re-enter the fallback state machine.

---

## 2. High-Level Architecture Diagram

```mermaid
flowchart TB
    subgraph Clients["External Clients & UI"]
        App["Client Applications"]
        Admin["Admin Dashboard"]
    end

    subgraph Core["PINGU Core Platform"]
        API["API Gateway / REST Service"]
        Sched["Scheduler Poller / Delayed Queue"]
        Orch["Fallback & Retry Orchestrator"]
        CB["Provider Circuit Breaker (Redis)"]
        WebhookIn["Inbound Webhook Ingestor"]
        WebhookOut["Outbound Event Dispatcher"]
    end

    subgraph Adapters["Channel Adapter Layer"]
        EmailAd["Email Adapter (SES / SendGrid)"]
        SmsAd["SMS Adapter (Twilio / SNS)"]
        WaAd["WhatsApp Adapter (Meta Cloud / Twilio)"]
    end

    subgraph Storage["Persistence & Queues"]
        PG[("PostgreSQL\n(Jobs, Policies, Logs)")]
        Redis[("Redis\n(Queues, Locks, Circuit State)")]
    end

    App & Admin -->|"HTTPS + Auth"| API
    API -->|"Store Jobs / Policies"| PG
    API -->|"Enqueue Immediate / Delayed"| Redis

    Sched -->|"Poll Due / Cron Jobs"| PG
    Sched -->|"Push Dispatch Task"| Redis

    Redis -->|"Consume Task"| Orch
    Orch -->|"Check Health"| CB
    Orch -->|"Send via Active Channel"| EmailAd & SmsAd & WaAd
    Orch -->|"Write Attempts & State"| PG

    EmailAd & SmsAd & WaAd -->|"Delivery / Bounce Webhooks"| WebhookIn
    WebhookIn -->|"Correlate provider_msg_id"| PG
    WebhookIn -->|"Trigger Fallback if Failed"| Redis

    Orch -->|"Terminal / Fallback Events"| WebhookOut
    WebhookOut -->|"Signed Callback"| App
```

---

## 3. Core Components

### 3.1 API Gateway & Policy Service
- Validates incoming schedule requests, idempotency keys, recipient contact formats, and template variables.
- Manages reusable **Fallback Policies** (channel sequences, retry counts, ACK timeouts).
- Provides read endpoints for delivery logs, attempt timelines, and aggregated metrics.

### 3.2 Scheduler Service
- **Delayed One-Off Schedules:** Short-horizon jobs can be placed directly onto a delayed queue (e.g., Redis ZSET / BullMQ delay); long-horizon jobs (`> 24h`) are stored in PostgreSQL (`scheduled_at`) and promoted into the dispatch queue by a periodic **Scheduler Poller** (e.g., every 5 seconds with `SELECT ... FOR UPDATE SKIP LOCKED`) to avoid memory bloat in Redis.
- **Recurring Schedules:** Cron jobs evaluate `next_run_at`, spawn a concrete `notification_job` instance, and advance `next_run_at` atomically.

### 3.3 Fallback & Retry Orchestrator (Workers)
- Stateless workers consuming dispatch tasks from the queue.
- Acquires a short-lived distributed lock per `notification_id` to guarantee sequential channel execution (preventing race conditions between an ACK timeout timer and a late webhook).
- Evaluates the current step in the fallback chain, invokes the corresponding **Channel Adapter**, classifies the response, and schedules either a retry, a timeout check, or an immediate fallback transition.

### 3.4 Channel Adapter Layer
A uniform interface abstracts provider-specific protocols:

```text
interface ChannelAdapter {
  channel: "email" | "sms" | "whatsapp"
  validateRecipient(recipient): ValidationResult
  renderPayload(template, variables): ChannelPayload
  send(payload, metadata): ProviderSendResult   // returns provider_msg_id or classified error
  parseWebhook(headers, body): DeliveryReceiptEvent
}
```

### 3.5 Inbound Webhook Ingestor & Timeout Watchdog
- **Webhook Ingestor:** Verifies provider signatures (HMAC / asymmetric keys), maps provider-specific status codes (`delivered`, `bounced`, `undelivered`, `failed`, `read`) to normalized PINGU statuses, and updates `delivery_attempts`.
- **Timeout Watchdog:** When a provider accepts a message asynchronously (`ACCEPTED`), PINGU schedules a delayed **ACK Timeout Check** (`ack_timeout_sec`). If no terminal confirmation arrives before the timeout expires and the policy treats unconfirmed delivery as timed out, the orchestrator triggers fallback to the next channel.

---

## 4. Notification Lifecycle State Machine

```mermaid
stateDiagram-v2
    [*] --> SCHEDULED : Job created (future)
    [*] --> QUEUED : Job created (immediate)
    SCHEDULED --> CANCELED : User cancels before dispatch
    SCHEDULED --> QUEUED : scheduled_at reached
    QUEUED --> DISPATCHING : Worker picks up step N
    DISPATCHING --> RETRY_WAIT : Transient error (attempt < max)
    RETRY_WAIT --> DISPATCHING : Backoff elapsed
    DISPATCHING --> AWAITING_ACK : Provider accepted async
    AWAITING_ACK --> DELIVERED : Webhook confirms delivery
    DISPATCHING --> DELIVERED : Sync delivery confirmed
    RETRY_WAIT --> FALLBACK_NEXT : Retries exhausted
    DISPATCHING --> FALLBACK_NEXT : Permanent error / Circuit OPEN
    AWAITING_ACK --> FALLBACK_NEXT : Failure webhook or ACK timeout
    FALLBACK_NEXT --> DISPATCHING : Next channel exists
    FALLBACK_NEXT --> FAILED : All channels exhausted
    DELIVERED --> [*]
    FAILED --> [*]
    CANCELED --> [*]
```

---

## 5. End-to-End Delivery & Fallback Sequence

```mermaid
sequenceDiagram
    autonumber
    participant Client
    participant API as PINGU API
    participant DB as PostgreSQL
    participant Worker as Fallback Orchestrator
    participant WA as WhatsApp Provider
    participant SMS as SMS Provider

    Client->>API: POST /v1/notifications (policy: WA -> SMS -> Email)
    API->>DB: Insert notification_job (SCHEDULED/QUEUED)
    API-->>Client: 202 Accepted (notification_id)

    Worker->>DB: Lock job & start Step 1 (WhatsApp)
    Worker->>WA: Send template message
    WA-->>Worker: 202 Accepted (wa_msg_123)
    Worker->>DB: Log attempt #1 (AWAITING_ACK)
    Worker->>Worker: Schedule ACK timeout check (60s)

    Note over WA,Worker: 15s later: recipient number not on WhatsApp
    WA->>API: POST /webhooks/whatsapp (status: failed, code: 131026)
    API->>DB: Update attempt #1 (FAILED_PERMANENT)
    API->>Worker: Enqueue fallback transition

    Worker->>DB: Lock job & start Step 2 (SMS)
    Worker->>SMS: Send SMS fallback
    SMS-->>Worker: 200 OK (sms_456)
    SMS->>API: POST /webhooks/sms (status: delivered)
    API->>DB: Update attempt #2 & job -> DELIVERED
    API-->>Client: Outbound Webhook (notification.delivered via sms)
```

---

## 6. Reliability & Concurrency Patterns

1. **Per-Job Distributed Locking:** Every state transition (retry, webhook update, timeout check, fallback advance) acquires a lock keyed by `lock:notif:{id}` (or database row-level `SELECT ... FOR UPDATE`). If a late `DELIVERED` webhook arrives right after fallback started, the state check sees `DELIVERED` and halts any further attempts.
2. **Idempotency Keys:**
   - **Client → PINGU:** Stored with a unique index `(tenant_id, idempotency_key)` so network retries return the existing `notification_id`.
   - **PINGU → Provider:** Passes `attempt_id` as the provider's idempotency/deduplication header where supported.
3. **Circuit Breaker per Provider:** Tracked in Redis using a sliding window error rate. If a provider exceeds e.g. `50%` failure over `20` requests (or `10` consecutive 5xx/timeouts), its circuit opens for `60s`, allowing PINGU to immediately skip to the next healthy channel.
4. **Dead-Letter Queue (DLQ):** Jobs that encounter unrecoverable internal/serialization errors after worker retries are moved to a DLQ with alerting for operator inspection.
