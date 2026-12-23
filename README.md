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

- **Scheduled & Immediate Dispatch:** One-time future scheduling (timezone-aware), recurring schedules (cron/interval), and immediate high-priority dispatch.
- **Multi-Channel Delivery:** Unified adapter interface supporting **Email**, **SMS**, and **WhatsApp** (extensible to Push/Voice).
- **Predefined Fallback Chains:** Configurable channel priority sequences (e.g., `WhatsApp → SMS → Email` for urgent payment alerts, or `Email → SMS` for appointment reminders).
- **Intelligent Failure Detection:** Distinguishes between *hard failures* (invalid address, unsubscribed, permanent bounce — trigger immediate fallback) and *soft/transient failures* (timeout, HTTP 429/5xx — retry with exponential backoff before fallback).
- **Managed Retries & Circuit Breaking:** Configurable retry counts, jittered backoff, and provider-level circuit breakers to bypass degraded providers automatically.
- **Full Auditability & Delivery Logs:** Immutable, timestamped attempt logs tracking every state transition, provider response, latency, and fallback trigger.
- **Idempotency & Deduplication:** Guarantees a notification is never accidentally delivered twice across retries or failover transitions.

---

## 3. Documentation Index

| Document | Purpose | Link |
| :--- | :--- | :--- |
| **Product Requirements (PRD)** | Personas, user stories, functional & non-functional requirements, KPIs | [docs/PRD.md](./docs/PRD.md) |
| **System Architecture** | High-level architecture, component design, state machine, sequence flows | [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) |
| **Fallback & Retry Engine Spec** | Failure taxonomy, retry matrix, fallback algorithm, channel rules, edge cases | [docs/FALLBACK_ENGINE_SPEC.md](./docs/FALLBACK_ENGINE_SPEC.md) |
| **Database Schema** | ER diagram, relational tables, indexing strategy, retention rules | [docs/DATABASE_SCHEMA.md](./docs/DATABASE_SCHEMA.md) |
| **API & Webhook Specification** | REST endpoints, request/response schemas, provider callback handling | [docs/API_SPEC.md](./docs/API_SPEC.md) |

---

## 4. High-Level Flow

```mermaid
flowchart LR
    Client["Client App / Admin UI"] -->|"Schedule / Send"| API["PINGU API"]
    API --> DB[("PostgreSQL")]
    Scheduler["Scheduler Worker"] -->|"Due Jobs"| Queue["Task Queue"]
    Queue --> Engine["Fallback & Retry Engine"]
    Engine -->|"Primary Channel"| WA["WhatsApp Adapter"]
    Engine -->|"Fallback 1"| SMS["SMS Adapter"]
    Engine -->|"Fallback 2"| Email["Email Adapter"]
    WA & SMS & Email -->|"Status / Webhooks"| Ingestor["Receipt Ingestor"]
    Ingestor -->|"Success / Fail"| Engine
    Engine -->|"Audit Trail"| Logs[("Delivery Logs")]
```

---

## 5. Suggested Technology Stack (Implementation Reference)

The documentation is designed to be stack-agnostic while mapping cleanly to a production-ready architecture:

- **Backend API & Workers:** Node.js (TypeScript / NestJS or Express) or Python (FastAPI + Celery/Dramatiq) or Go
- **Primary Database:** PostgreSQL (transactional jobs, policies, delivery logs)
- **Queue & Scheduling:** Redis + BullMQ / RabbitMQ / Temporal (for delayed jobs, backoff retries, and distributed locks)
- **Channel Providers (Adapters):**
  - **Email:** AWS SES / SendGrid / Postmark / Resend
  - **SMS:** Twilio / AWS SNS / MSG91
  - **WhatsApp:** Meta WhatsApp Cloud API / Twilio WhatsApp
- **Dashboard / Frontend:** Next.js / React + Tailwind CSS (schedule management, fallback policy builder, delivery log explorer)
