# Database Schema & Data Model — PINGU

**Project:** PINGU — Scheduled Multi-Channel Notification Fallback Engine  
**Target RDBMS:** PostgreSQL 15+ (scale-out target)  
**Current Implementation:** `node:sqlite` (`DatabaseSync`, WAL mode) with additive versioned migrations v1–v7 in [`src/db/schema.ts`](../src/db/schema.ts)  
**Version:** 1.1  

> **Implemented Migrations Summary (`schema_migrations`):**  
> In addition to the core tables below, the live SQLite schema includes:  
> - **v1 (`durable_deadlines_and_provider_health`):** `next_retry_at`, `ack_deadline_at`, `last_error`, `updated_at` on `notification_jobs`; `provider_health` table for persistent circuit-breaker state.  
> - **v2 (`api_keys_and_rbac`):** `api_keys` table storing SHA-256 `key_hash`, `key_prefix`, `role` (`ADMIN`/`DEVELOPER`/`VIEWER`), `expires_at`, and `revoked_at`.  
> - **v3 (`persistent_leases_and_attempt_dedupe`):** `lease_owner`, `lease_expires_at` on `notification_jobs`; unique index on `(job_id, step_order, attempt_number)` in `delivery_attempts`.  
> - **v4 (`encrypted_provider_credentials`):** `credentials_enc` (AES-256-GCM ciphertext) and `credentials_updated_at` on `provider_configs`.  
> - **v5 (`rotate_demo_webhook_secret`):** Replaces legacy demo webhook secrets with random per-tenant secrets.  
> - **v6 (`analytics_indexes_and_simulator_flag`):** `is_simulator` flag and tenant/date indexes on `notification_jobs`.  
> - **v7 (`outbound_webhook_deliveries`):** Delivery attempt log for outbound client webhooks (`status`, `http_status`, `attempt_count`, `error_message`).  

---

## 1. Entity-Relationship Diagram

```mermaid
erDiagram
    TENANTS ||--o{ FALLBACK_POLICIES : owns
    TENANTS ||--o{ NOTIFICATION_TEMPLATES : owns
    TENANTS ||--o{ RECURRING_SCHEDULES : defines
    TENANTS ||--o{ NOTIFICATION_JOBS : schedules
    TENANTS ||--o{ PROVIDER_CONFIGS : configures

    FALLBACK_POLICIES ||--o{ FALLBACK_POLICY_STEPS : contains
    FALLBACK_POLICIES ||--o{ NOTIFICATION_JOBS : governs
    NOTIFICATION_TEMPLATES ||--o{ NOTIFICATION_JOBS : formats
    RECURRING_SCHEDULES ||--o{ NOTIFICATION_JOBS : spawns

    NOTIFICATION_JOBS ||--o{ DELIVERY_ATTEMPTS : tracks
    PROVIDER_CONFIGS ||--o{ DELIVERY_ATTEMPTS : executes
    DELIVERY_ATTEMPTS ||--o{ DELIVERY_LOGS : emits
    DELIVERY_ATTEMPTS ||--o{ WEBHOOK_EVENTS : correlates
```

---

## 2. Core Tables

### 2.1 `tenants`
Stores organizations/projects using PINGU and their outbound callback settings.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Tenant identifier |
| `name` | `VARCHAR(120)` | `NOT NULL` | Organization or application name |
| `api_key_hash` | `TEXT` | `NOT NULL, UNIQUE` | Hashed API key for authentication |
| `webhook_url` | `TEXT` | `NULL` | Client URL for status/fallback callbacks |
| `webhook_secret` | `TEXT` | `NULL` | Encrypted HMAC secret for signing callbacks |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Creation timestamp |

---

### 2.2 `provider_configs`
Stores credentials and priority weights for channel providers (Email/SMS/WhatsApp).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Provider configuration ID |
| `tenant_id` | `UUID` | `FK -> tenants.id` | Owning tenant |
| `channel` | `VARCHAR(20)` | `NOT NULL` | `email`, `sms`, or `whatsapp` |
| `provider_name` | `VARCHAR(40)` | `NOT NULL` | e.g., `ses`, `sendgrid`, `twilio`, `meta_wa` |
| `credentials_enc` | `BYTEA` | `NOT NULL` | AES-256 encrypted JSON credentials |
| `is_active` | `BOOLEAN` | `NOT NULL, DEFAULT TRUE` | Manual enable/disable toggle |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Creation timestamp |

---

### 2.3 `fallback_policies` & `fallback_policy_steps`
Defines reusable channel priority chains and retry settings.

#### `fallback_policies`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Policy ID |
| `tenant_id` | `UUID` | `FK -> tenants.id` | Owning tenant |
| `name` | `VARCHAR(100)` | `NOT NULL` | e.g., `Emergency Alert Chain` |
| `priority` | `VARCHAR(20)` | `NOT NULL, DEFAULT 'NORMAL'` | `CRITICAL`, `HIGH`, `NORMAL`, `LOW` |
| `treat_unacked_as_failure` | `BOOLEAN` | `NOT NULL, DEFAULT TRUE` | Whether ACK timeout triggers fallback |
| `respect_quiet_hours` | `BOOLEAN` | `NOT NULL, DEFAULT FALSE` | Defer non-critical messages during quiet hours |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Creation timestamp |

#### `fallback_policy_steps`
| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Step ID |
| `policy_id` | `UUID` | `FK -> fallback_policies.id` | Parent policy |
| `step_order` | `SMALLINT` | `NOT NULL` | 0-indexed channel priority (`0`, `1`, `2`...) |
| `channel` | `VARCHAR(20)` | `NOT NULL` | `email`, `sms`, `whatsapp` |
| `provider_config_id` | `UUID` | `FK -> provider_configs.id` | Specific provider config to use |
| `max_retries` | `SMALLINT` | `NOT NULL, DEFAULT 2` | Max transient retries before fallback |
| `base_delay_sec` | `INTEGER` | `NOT NULL, DEFAULT 15` | Initial backoff delay |
| `max_backoff_sec` | `INTEGER` | `NOT NULL, DEFAULT 120` | Cap for exponential backoff |
| `ack_timeout_sec` | `INTEGER` | `NOT NULL, DEFAULT 90` | Wait window for async delivery receipt |

*Unique Constraint:* `(policy_id, step_order)`.

---

### 2.4 `notification_templates`
Stores multi-channel message variants per notification type.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Template ID |
| `tenant_id` | `UUID` | `FK -> tenants.id` | Owning tenant |
| `slug` | `VARCHAR(80)` | `NOT NULL` | e.g., `payment_overdue_v1` |
| `channel_variants` | `JSONB` | `NOT NULL` | Per-channel subject/body/provider template IDs |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Creation timestamp |

---

### 2.5 `recurring_schedules`
Optional parent record for cron/interval-based recurring notifications.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Schedule ID |
| `tenant_id` | `UUID` | `FK -> tenants.id` | Owning tenant |
| `cron_expression` | `VARCHAR(64)` | `NOT NULL` | Standard 5-field cron (e.g. `0 9 * * 1`) |
| `timezone` | `VARCHAR(64)` | `NOT NULL, DEFAULT 'UTC'` | IANA timezone |
| `payload_template` | `JSONB` | `NOT NULL` | Static/dynamic payload for spawned jobs |
| `policy_id` | `UUID` | `FK -> fallback_policies.id` | Fallback policy |
| `next_run_at` | `TIMESTAMPTZ` | `NOT NULL` | Next scheduled trigger time |
| `status` | `VARCHAR(20)` | `NOT NULL, DEFAULT 'ACTIVE'` | `ACTIVE`, `PAUSED`, `COMPLETED` |

---

### 2.6 `notification_jobs`
Represents each individual notification execution instance.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Notification ID |
| `tenant_id` | `UUID` | `FK -> tenants.id` | Owning tenant |
| `idempotency_key` | `VARCHAR(128)` | `NULL` | Client-supplied dedupe key |
| `policy_id` | `UUID` | `FK -> fallback_policies.id` | Policy governing this job |
| `template_id` | `UUID` | `NULL, FK -> notification_templates.id` | Optional template reference |
| `recurring_schedule_id` | `UUID` | `NULL, FK -> recurring_schedules.id` | Source recurring schedule if any |
| `recipient` | `JSONB` | `NOT NULL` | `{ email, phone_sms, phone_whatsapp, tz, opt_outs }` |
| `payload` | `JSONB` | `NOT NULL` | Variables or inline channel messages |
| `status` | `VARCHAR(24)` | `NOT NULL` | `SCHEDULED`, `QUEUED`, `DISPATCHING`, `RETRY_WAIT`, `AWAITING_ACK`, `DELIVERED`, `FAILED`, `CANCELED`, `EXPIRED` |
| `current_step_index` | `SMALLINT` | `NOT NULL, DEFAULT 0` | Active index in policy chain |
| `current_retry` | `SMALLINT` | `NOT NULL, DEFAULT 0` | Retry counter on current step |
| `delivered_channel` | `VARCHAR(20)` | `NULL` | Channel that succeeded |
| `scheduled_at` | `TIMESTAMPTZ` | `NOT NULL` | Target dispatch time |
| `expires_at` | `TIMESTAMPTZ` | `NULL` | Optional hard expiration cutoff |
| `completed_at` | `TIMESTAMPTZ` | `NULL` | Terminal state timestamp |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Creation timestamp |

*Unique Index:* `(tenant_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.  
*Scheduler Polling Index:* `(status, scheduled_at) WHERE status = 'SCHEDULED'`.

---

### 2.7 `delivery_attempts`
One row per concrete send invocation against a channel provider.

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `UUID` | `PK` | Attempt ID |
| `job_id` | `UUID` | `FK -> notification_jobs.id` | Parent notification |
| `step_order` | `SMALLINT` | `NOT NULL` | Policy step index |
| `attempt_number` | `SMALLINT` | `NOT NULL` | 1-based attempt within step |
| `channel` | `VARCHAR(20)` | `NOT NULL` | `email`, `sms`, `whatsapp` |
| `provider_config_id` | `UUID` | `NULL, FK -> provider_configs.id` | Provider used |
| `provider_msg_id` | `VARCHAR(160)` | `NULL` | External message ID for webhook correlation |
| `status` | `VARCHAR(24)` | `NOT NULL` | `SKIPPED`, `AWAITING_ACK`, `DELIVERED`, `LATE_DELIVERED`, `RETRY_SCHEDULED`, `TIMED_OUT`, `FAILED` |
| `error_class` | `VARCHAR(24)` | `NULL` | `TRANSIENT`, `PERMANENT_RECIPIENT`, `PERMANENT_CONTENT`, `PROVIDER_OUTAGE` |
| `error_code` | `VARCHAR(64)` | `NULL` | Provider or normalized error code |
| `error_message` | `TEXT` | `NULL` | Diagnostic detail |
| `latency_ms` | `INTEGER` | `NULL` | Provider API round-trip latency |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Attempt timestamp |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Last status update timestamp |

*Correlation Index:* `(provider_msg_id) WHERE provider_msg_id IS NOT NULL`.

---

### 2.8 `delivery_logs` (Immutable Audit Stream)
Append-only timeline of all lifecycle events (`CREATED`, `DISPATCHED`, `RETRY_SCHEDULED`, `FALLBACK_TRIGGERED`, `WEBHOOK_RECEIVED`, `DELIVERED`, `FAILED`).

| Column | Type | Constraints | Description |
| :--- | :--- | :--- | :--- |
| `id` | `BIGSERIAL` | `PK` | Monotonic log ID |
| `job_id` | `UUID` | `FK -> notification_jobs.id` | Related notification |
| `attempt_id` | `UUID` | `NULL, FK -> delivery_attempts.id` | Related attempt if applicable |
| `event_type` | `VARCHAR(40)` | `NOT NULL` | Event identifier |
| `channel` | `VARCHAR(20)` | `NULL` | Relevant channel |
| `details` | `JSONB` | `NOT NULL, DEFAULT '{}'` | Structured metadata (from/to channel, reason, code) |
| `occurred_at` | `TIMESTAMPTZ` | `NOT NULL, DEFAULT NOW()` | Event timestamp |

---

## 3. Partitioning & Retention Notes

- **Monthly Range Partitioning:** `delivery_logs` and `delivery_attempts` should be range-partitioned by `occurred_at` / `created_at` (monthly) so historical logs can be archived to cold object storage or dropped efficiently after retention compliance (e.g., 90 days hot in PostgreSQL, 1+ year in S3/Parquet).
- **PII Protection:** Avoid storing raw sensitive message bodies indefinitely in `delivery_logs.details`; store template IDs and sanitized metadata, and mask email/phone numbers in UI query projections.
