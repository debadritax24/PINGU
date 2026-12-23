# Fallback, Failure Detection & Retry Engine Specification — PINGU

**Project:** PINGU — Scheduled Multi-Channel Notification Fallback Engine  
**Version:** 1.0  

---

## 1. Purpose

This document defines the exact decision rules governing how PINGU detects failures, classifies errors, manages retries, traverses fallback chains, and prevents duplicate or out-of-order deliveries across **Email**, **SMS**, and **WhatsApp**.

---

## 2. Failure Taxonomy

Every error—whether synchronous (from an HTTP API call) or asynchronous (from a delivery receipt webhook or timeout)—is normalized into one of four classes:

| Failure Class | Definition | Examples | Engine Action |
| :--- | :--- | :--- | :--- |
| **TRANSIENT** | Temporary network, throttling, or upstream server issue | HTTP `429`, `500`, `502`, `503`, `504`, TCP reset, socket timeout | **Retry** same channel with exponential backoff until `max_retries` exhausted, then **Fallback**. |
| **PERMANENT_RECIPIENT** | Recipient cannot be reached on this channel | Invalid email/phone format, hard email bounce (`550 5.1.1`), landline SMS rejection, number not registered on WhatsApp (`131026`), user opted out/blocked | **Skip remaining retries** on this channel; **Immediate Fallback** to next channel. |
| **PERMANENT_CONTENT** | Payload rejected due to policy/template violation | Unapproved WhatsApp template, blocked SMS DLT template ID, missing required variable | **Immediate Fallback** (if alternate channel template is valid) or fail job if unrecoverable. |
| **PROVIDER_OUTAGE** | Circuit breaker is `OPEN` for this provider | Repeated 5xx/timeouts tripped sliding-window threshold | **Bypass channel immediately** (0 attempts wasted) and **Fallback** to next healthy channel. |

---

## 3. Retry Strategy

### 3.1 Exponential Backoff with Full Jitter
To prevent thundering-herd spikes against recovering providers, retry delays follow:

$$\text{delay} = \text{random}(0, \min(\text{max\_backoff}, \text{base\_delay} \times 2^{\text{attempt} - 1}))$$

### 3.2 Default Retry Matrix (Configurable per Policy)

| Channel | Default `max_retries` | `base_delay_sec` | `max_backoff_sec` | `ack_timeout_sec` |
| :--- | :---: | :---: | :---: | :---: |
| **WhatsApp** | 2 | 10s | 60s | 90s |
| **SMS** | 3 | 15s | 120s | 120s |
| **Email** | 3 | 30s | 300s | 180s |

> **Urgent / Emergency Mode Override:** Policies marked `priority = "CRITICAL"` (e.g., emergency announcements, OTP/fraud alerts) can use tighter bounds (`max_retries = 1`, `base_delay = 3s`, `ack_timeout = 30s`) so failover across channels completes in under a minute.

---

## 4. Fallback Chain Traversal Algorithm

Each notification references a **Fallback Policy** containing an ordered list of channel steps: e.g., `["whatsapp", "sms", "email"]`.

```text
function processNotificationStep(job_id):
  acquire_lock(job_id)
  job = db.getJob(job_id)

  if job.status in ["DELIVERED", "FAILED", "CANCELED"]:
    return  // Terminal guard prevents duplicate execution

  policy = db.getPolicy(job.policy_id)

  while job.current_step_index < len(policy.steps):
    step = policy.steps[job.current_step_index]
    channel = step.channel

    // 1. Pre-flight eligibility checks
    if not recipient.hasContactFor(channel) or recipient.isOptedOut(channel):
      logAttempt(job, channel, status="SKIPPED", reason="NO_CONTACT_OR_OPT_OUT")
      job.current_step_index += 1
      continue

    if circuitBreaker.isOpen(step.provider):
      logAttempt(job, channel, status="SKIPPED", reason="CIRCUIT_OPEN")
      job.current_step_index += 1
      continue

    // 2. Execute send via adapter
    result = adapter[channel].send(job.payload, step.config)

    if result.status == "DELIVERED_SYNC":
      markJobDelivered(job, channel, result.provider_msg_id)
      return

    if result.status == "ACCEPTED_ASYNC":
      logAttempt(job, channel, status="AWAITING_ACK", msg_id=result.provider_msg_id)
      scheduleAckTimeout(job.id, attempt_id, step.ack_timeout_sec)
      return  // Wait for webhook or timeout

    // 3. Handle synchronous error
    if result.error_class == "TRANSIENT" and job.current_retry < step.max_retries:
      job.current_retry += 1
      delay = computeJitteredBackoff(step, job.current_retry)
      logAttempt(job, channel, status="RETRY_SCHEDULED", error=result.error)
      scheduleRetry(job.id, delay)
      return

    // Exhausted retries or permanent error -> advance fallback
    logAttempt(job, channel, status="FAILED", error=result.error)
    job.current_step_index += 1
    job.current_retry = 0

  // All channels exhausted
  markJobFailed(job, reason="ALL_CHANNELS_EXHAUSTED")
```

---

## 5. Asynchronous Failure & ACK Timeout Handling

Because SMS carriers, WhatsApp, and SMTP servers often accept a message (`202 Accepted`) and fail seconds later, PINGU handles two asynchronous signals:

1. **Failure Webhook Arrives (`bounced`, `undelivered`, `failed`):**
   - Look up `delivery_attempt` by `provider_msg_id`.
   - Ignore if the job is already `DELIVERED` or if the attempt has already moved past `AWAITING_ACK`.
   - Classify the provider error code (`TRANSIENT` vs `PERMANENT`).
   - Cancel pending ACK timeout timer and either schedule a retry or advance `current_step_index` and re-enqueue `processNotificationStep(job_id)`.
2. **ACK Timeout Expires:**
   - Triggered if `AWAITING_ACK` has not received a `DELIVERED` or `FAILED` webhook within `ack_timeout_sec`.
   - **Important Policy Option (`treat_unacked_as_failure`):**
     - For *critical alerts* (`true`): mark attempt `TIMED_OUT` and trigger fallback to the next channel.
     - For *best-effort reminders* (`false`): treat `SENT/ACCEPTED` as sufficient if the provider doesn't guarantee delivery receipts (e.g., certain SMTP relays).
   - **Late Delivery Race Guard:** If a `DELIVERED` webhook for Channel 1 arrives *after* Channel 2 has already been dispatched, the attempt for Channel 1 is updated to `LATE_DELIVERED` and the job is marked `DELIVERED`, preventing Channel 3 from firing.

---

## 6. Channel-Specific Constraints & Edge Cases

| Channel | Key Constraints Handled by Adapter |
| :--- | :--- |
| **Email** | Distinguishes **Soft Bounce** (mailbox full → `TRANSIENT`) vs **Hard Bounce** (unknown user → `PERMANENT_RECIPIENT`). Validates syntax/MX records pre-send when enabled. |
| **SMS** | Enforces character/segment limits, regional sender ID / DLT template registration IDs, and maps carrier error codes (e.g., unreachable handset vs invalid number). |
| **WhatsApp** | Enforces pre-approved template name + language + variable mapping outside the 24-hour customer service window. Falls back immediately when recipient lacks a WhatsApp account. |

### Edge Cases
- **Quiet Hours / Timezone Windows:** Optional policy rule (`allowed_window: 08:00–21:00 recipient_tz`) defers non-emergency notifications to the next open window, while `CRITICAL` notifications bypass quiet hours.
- **Job Expiration (`expires_at`):** Time-sensitive alerts (e.g., OTPs or flash event updates) accept an `expires_at` timestamp. If a retry or fallback wakes up past `expires_at`, the job terminates as `EXPIRED` instead of delivering stale information.
- **Recurring Schedule Overlap:** If a recurring cron fires while the previous instance is still retrying, each instance gets a distinct `notification_id` so schedules never block one another.
