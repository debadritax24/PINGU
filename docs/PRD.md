# Product Requirements Document (PRD) — PINGU

**Project:** PINGU — Scheduled Multi-Channel Notification Fallback Engine  
**Version:** 1.0  
**Status:** Draft  

---

## 1. Executive Summary

PINGU is an intelligent, multi-channel notification scheduling and delivery orchestration engine. Organizations integrate PINGU to schedule and send critical communications (appointment reminders, payment alerts, event updates, emergency announcements) across **Email**, **SMS**, and **WhatsApp**. When a primary channel fails—due to invalid contact details, provider outages, carrier filtering, or delivery timeouts—PINGU automatically retries transient failures and falls back through predefined alternative channels while maintaining a complete audit trail.

---

## 2. Goals & Non-Goals

### 2.1 Goals
- **Maximize Delivery Reliability:** Achieve near-zero missed critical notifications by combining bounded retries with automated multi-channel fallback.
- **Flexible Scheduling:** Support immediate dispatch, scheduled future timestamps (with timezone support), and recurring schedules.
- **Configurable Fallback Policies:** Allow teams to define reusable channel priority chains, retry limits, and timeout thresholds per notification category (e.g., *Emergency*, *Payment*, *Reminder*).
- **Real-Time Failure Detection:** Detect synchronous API errors *and* asynchronous delivery failures (bounces, undelivered carrier receipts, read/delivery timeouts).
- **Observability & Auditability:** Provide searchable delivery logs, per-attempt statuses, failure reasons, and channel-level delivery analytics.

### 2.2 Non-Goals (Out of Scope for v1)
- Building custom underlying telecom/SMTP infrastructure (PINGU integrates with third-party providers via adapters).
- Bidirectional conversational chat inbox / customer support ticketing.
- Marketing campaign A/B testing or bulk newsletter drag-and-drop email builders.

---

## 3. Target Personas

| Persona | Role | Primary Needs |
| :--- | :--- | :--- |
| **Application Developer** | Integrates PINGU into business apps (billing, booking, alerts) | Simple REST API, idempotency keys, webhooks for final status, clear error codes. |
| **Operations / Admin User** | Manages notification schedules, policies, and monitors incidents | Dashboard to schedule broadcasts, configure fallback chains, inspect failed logs, manually re-trigger. |
| **End Recipient** | Receives appointment/payment/emergency notifications | Timely delivery on a reachable channel without receiving duplicate spam across all channels simultaneously. |

---

## 4. User Stories & Acceptance Criteria

### US-1: Schedule a Multi-Channel Notification
> *As an Application Developer or Admin, I want to schedule a notification for a specific date/time with a target recipient and fallback policy, so it is delivered reliably without manual intervention.*
- **Acceptance Criteria:**
  - User can specify recipient contact details (`email`, `phone_sms`, `phone_whatsapp`), message payload/template, `scheduled_at` (ISO-8601 with timezone), and `policy_id`.
  - Scheduled notifications can be updated or canceled before dispatch begins.
  - System validates required contact fields for at least one channel in the chosen fallback chain.

### US-2: Automatic Retry on Transient Failures
> *As an Operations User, I want transient delivery errors (e.g., network timeout, provider 5xx, rate limit) to be retried automatically, so temporary glitches don't cause premature channel switching or lost messages.*
- **Acceptance Criteria:**
  - Transient errors trigger retries using configurable exponential backoff (e.g., 10s, 30s, 90s) up to `max_retries`.
  - Each retry attempt is recorded in `delivery_logs` with attempt number, error code, and timestamp.

### US-3: Automated Fallback on Persistent Failure
> *As an Operations User, I want PINGU to switch to the next configured channel when a channel permanently fails or exhausts retries, so the user still receives the alert.*
- **Acceptance Criteria:**
  - Permanent failures (e.g., invalid phone number, bounced email, opted-out WhatsApp) skip remaining retries on that channel and immediately advance to the next channel in the policy.
  - Asynchronous delivery failures (e.g., SMS `undelivered` webhook or WhatsApp delivery timeout) trigger fallback to the next channel.
  - Once any channel reports `DELIVERED` (or `SENT` when confirmation isn't supported), fallback execution stops to prevent duplicate alerts.

### US-4: Delivery Log & Audit Trail Inspection
> *As an Admin, I want to view the complete timeline of every notification—scheduled time, channels attempted, retries, fallback transitions, and final outcome—for compliance and troubleshooting.*
- **Acceptance Criteria:**
  - Logs are filterable by status (`SCHEDULED`, `IN_PROGRESS`, `DELIVERED`, `FAILED`, `CANCELED`), channel, recipient, date range, and policy.
  - Clicking a notification displays an ordered step-by-step timeline of all attempts and raw provider status codes.

### US-5: Provider Health & Circuit Breaker Visibility
> *As an Operations User, I want the system to detect when a channel provider is down and route around it, so emergency announcements aren't delayed waiting for dead endpoints.*
- **Acceptance Criteria:**
  - Repeated consecutive failures for a provider trip its circuit breaker (`OPEN` state) for a cooldown window.
  - While `OPEN`, new notifications skip straight to the next healthy channel in the fallback chain.

---

## 5. Functional Requirements

| ID | Category | Requirement |
| :--- | :--- | :--- |
| **FR-1** | Scheduling | Support immediate (`send_now`), delayed one-off (`scheduled_at`), and recurring (`cron_expression`) notifications. |
| **FR-2** | Channels | Support at least three channels at launch: **Email**, **SMS**, and **WhatsApp**, via pluggable provider adapters. |
| **FR-3** | Fallback Policies | Allow defining ordered channel chains (e.g., `["whatsapp", "sms", "email"]`), per-channel retry count, backoff strategy, and acknowledgment timeout (`ack_timeout_sec`). |
| **FR-4** | Failure Detection | Detect both synchronous send errors (HTTP 4xx/5xx, network timeout) and asynchronous delivery failures (provider webhooks, missing ACK past timeout). |
| **FR-5** | Channel Content Adaptation | Support channel-specific message formatting/templates (e.g., HTML+Subject for Email, plain text 160-char aware for SMS, approved template IDs + variables for WhatsApp). |
| **FR-6** | Idempotency | Support an `idempotency_key` on creation requests to prevent duplicate schedules on client retries. |
| **FR-7** | Recipient Preferences & Opt-Out | Respect per-channel opt-out/DND flags; skip opted-out channels automatically and advance to the next eligible channel. |
| **FR-8** | Delivery Logging | Record immutable delivery attempt records including channel, provider, attempt #, latency, error classification (`TRANSIENT` / `PERMANENT`), and provider message ID. |
| **FR-9** | Outbound Webhooks | Notify client systems via webhook when a notification reaches a terminal state (`DELIVERED`, `FAILED`) or switches channels (`FALLBACK_TRIGGERED`). |

---

## 6. Non-Functional Requirements

| Category | Target / Constraint |
| :--- | :--- |
| **Reliability** | At-least-once job execution with idempotency guards so a notification is never silently dropped. |
| **Latency** | Scheduled notifications dispatched within `≤ 5 seconds` of target `scheduled_at` under normal load. |
| **Scalability** | Horizontally scalable stateless API and worker nodes capable of processing `1,000+ notifications/minute` burst traffic. |
| **Security** | API key / JWT auth, encrypted provider credentials at rest (AES-256 / KMS), HMAC-SHA256 verification on inbound/outbound webhooks, PII masking in UI logs. |
| **Observability** | Structured JSON logs, Prometheus-compatible metrics (delivery rate, fallback rate, per-channel latency, queue depth). |
| **Extensibility** | Adding a new channel (e.g., Push, Slack, Voice) requires only implementing the standard Channel Adapter interface without modifying core fallback logic. |

---

## 7. Success Metrics (KPIs)

1. **Overall Delivery Success Rate:** `% of scheduled notifications reaching DELIVERED state` (Target: `≥ 99.5%` when ≥ 2 channels exist).
2. **Fallback Recovery Rate:** `% of notifications rescued by a fallback channel after primary channel failure`.
3. **Time-to-Deliver (TTD):** Median and p95 elapsed time from `scheduled_at` to `DELIVERED`.
4. **False-Positive Duplicate Rate:** `% of notifications delivered on >1 channel` (Target: `< 0.1%`).
