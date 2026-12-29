# API & Webhook Specification — PINGU

**Base URL:** `https://api.pingu.example/v1`  
**Authentication:** Bearer API Key (`Authorization: Bearer <API_KEY>`)  
**Content-Type:** `application/json`  

---

## 1. Notifications API

### 1.1 Schedule or Send a Notification
Creates an immediate or scheduled multi-channel notification governed by a fallback policy.

- **Endpoint:** `POST /v1/notifications`
- **Headers:**
  - `Authorization: Bearer <API_KEY>`
  - `Idempotency-Key: <unique-client-key>` *(recommended)*

#### Request Body
```json
{
  "policy_id": "pol_01J9X8K2M4",
  "template_id": "tpl_payment_alert",
  "scheduled_at": "2026-12-24T10:00:00+05:30",
  "expires_at": "2026-12-24T12:00:00+05:30",
  "recipient": {
    "id": "usr_9821",
    "email": "alex@example.com",
    "phone_sms": "+919876543210",
    "phone_whatsapp": "+919876543210",
    "timezone": "Asia/Kolkata"
  },
  "variables": {
    "customer_name": "Alex",
    "amount": "INR 2,499",
    "due_date": "2026-12-25"
  },
  "metadata": {
    "invoice_id": "INV-2026-441"
  }
}
```
> Omit `scheduled_at` (or set to `null`) for immediate dispatch.

#### Response (`202 Accepted`)
```json
{
  "notification_id": "ntf_01J9X8P0Q7",
  "status": "SCHEDULED",
  "policy_id": "pol_01J9X8K2M4",
  "scheduled_at": "2026-12-24T04:30:00Z",
  "created_at": "2026-12-23T17:18:22Z"
}
```

---

### 1.2 Get Notification Status & Delivery Timeline
Returns current status, delivered channel, and full attempt/fallback history.

- **Endpoint:** `GET /v1/notifications/{notification_id}`

#### Response (`200 OK`)
```json
{
  "notification_id": "ntf_01J9X8P0Q7",
  "status": "DELIVERED",
  "delivered_channel": "sms",
  "scheduled_at": "2026-12-24T04:30:00Z",
  "completed_at": "2026-12-24T04:30:19Z",
  "attempts": [
    {
      "attempt_id": "att_01",
      "step_order": 0,
      "attempt_number": 1,
      "channel": "whatsapp",
      "provider": "meta_wa",
      "status": "FAILED",
      "error_class": "PERMANENT_RECIPIENT",
      "error_code": "131026",
      "error_message": "Recipient phone number not registered on WhatsApp",
      "created_at": "2026-12-24T04:30:01Z"
    },
    {
      "attempt_id": "att_02",
      "step_order": 1,
      "attempt_number": 1,
      "channel": "sms",
      "provider": "twilio",
      "provider_msg_id": "SM9f82a1bc",
      "status": "DELIVERED",
      "latency_ms": 210,
      "created_at": "2026-12-24T04:30:03Z"
    }
  ],
  "timeline": [
    { "event": "CREATED", "occurred_at": "2026-12-23T17:18:22Z" },
    { "event": "DISPATCHED", "channel": "whatsapp", "occurred_at": "2026-12-24T04:30:01Z" },
    { "event": "FALLBACK_TRIGGERED", "from": "whatsapp", "to": "sms", "reason": "PERMANENT_RECIPIENT", "occurred_at": "2026-12-24T04:30:03Z" },
    { "event": "DELIVERED", "channel": "sms", "occurred_at": "2026-12-24T04:30:19Z" }
  ]
}
```

---

### 1.3 Reschedule or Cancel a Notification
- **Update Schedule:** `PATCH /v1/notifications/{notification_id}` (body: `{ "scheduled_at": "..." }`) — allowed only while `status == "SCHEDULED"`.
- **Cancel Notification:** `POST /v1/notifications/{notification_id}/cancel` — transitions `SCHEDULED` or `QUEUED` jobs to `CANCELED`. Returns `409 Conflict` if already in a terminal state.

---

### 1.4 Query Delivery Logs
- **Endpoint:** `GET /v1/logs`
- **Query Params:** `event_type`, `channel`, `job_id`, `limit` (positive integer, max 300)

---

## 2. Fallback Policies API

### 2.1 Create Fallback Policy
- **Endpoint:** `POST /v1/policies`

#### Request Body
```json
{
  "name": "Payment Alert Fallback Chain",
  "priority": "HIGH",
  "treat_unacked_as_failure": true,
  "respect_quiet_hours": false,
  "steps": [
    {
      "step_order": 0,
      "channel": "whatsapp",
      "provider_config_id": "prv_meta_01",
      "max_retries": 1,
      "base_delay_sec": 10,
      "max_backoff_sec": 30,
      "ack_timeout_sec": 60
    },
    {
      "step_order": 1,
      "channel": "sms",
      "provider_config_id": "prv_twilio_01",
      "max_retries": 2,
      "base_delay_sec": 15,
      "max_backoff_sec": 60,
      "ack_timeout_sec": 90
    },
    {
      "step_order": 2,
      "channel": "email",
      "provider_config_id": "prv_ses_01",
      "max_retries": 3,
      "base_delay_sec": 30,
      "max_backoff_sec": 180,
      "ack_timeout_sec": 180
    }
  ]
}
```

- **List Policies:** `GET /v1/policies`
- **Update Policy:** `PATCH /v1/policies/{policy_id}`
- **Delete Policy:** `DELETE /v1/policies/{policy_id}`

---

## 3. Recurring Schedules API

- **Create Recurring Schedule:** `POST /v1/schedules`
  ```json
  {
    "policy_id": "pol_01J9X8K2M4",
    "template_id": "tpl_appointment_reminder",
    "cron_expression": "0 9 * * 1-5",
    "timezone": "Asia/Kolkata",
    "recipient": { "email": "ops@example.com", "phone_sms": "+919876543210" },
    "variables": { "event": "Daily Standup" }
  }
  ```
- **Pause / Resume:** `POST /v1/schedules/{schedule_id}/pause` | `/resume`

---

## 4. Provider Health & Analytics API

- **Provider Configs:** `GET /v1/providers`, `POST /v1/providers` (ADMIN)
- **Provider Circuit Status:** `GET /v1/providers/health` — returns `CLOSED`, `OPEN`, or `HALF_OPEN` state plus recent failure rates per provider.
- **Delivery Metrics:** `GET /v1/analytics/summary` — returns delivery success rate, fallback recovery rate, average time-to-deliver, recent 14-day daily volume, and breakdown by channel.

---

## 5. Webhooks

### 5.1 Inbound Provider Webhooks (Provider → PINGU)
- `POST /v1/webhooks/inbound/{provider_name}`
- Verifies provider signature headers (e.g., `X-Twilio-Signature`, `X-Hub-Signature-256`, AWS SNS certificate).
- Normalizes delivery receipts (`delivered`, `bounced`, `undelivered`, `failed`) and feeds failures directly into the Fallback Orchestrator.

### 5.2 Outbound Client Webhooks (PINGU → Client App)
PINGU signs outbound events using `X-PINGU-Signature: t=<unix>,v1=<hmac_sha256>`.

Supported event types:
- `notification.delivered`
- `notification.fallback_triggered`
- `notification.failed` (all channels exhausted)
- `notification.expired`

```json
{
  "event_id": "evt_01J9X91ABC",
  "event_type": "notification.fallback_triggered",
  "timestamp": "2026-12-24T04:30:03Z",
  "data": {
    "notification_id": "ntf_01J9X8P0Q7",
    "from_channel": "whatsapp",
    "to_channel": "sms",
    "reason": "PERMANENT_RECIPIENT",
    "error_code": "131026"
  }
}
```

---

## 6. Standard Error Responses

| HTTP Status | Code | Meaning |
| :---: | :--- | :--- |
| `400` | `INVALID_REQUEST` | Missing required fields or malformed contact/cron format |
| `401` | `UNAUTHORIZED` | Invalid or missing API key |
| `404` | `NOT_FOUND` | Notification, policy, or template does not exist |
| `409` | `STATE_CONFLICT` | Cannot cancel/reschedule a notification already in progress or completed |
| `422` | `NO_ELIGIBLE_CHANNEL` | Recipient has no contact details matching any step in the policy |
| `429` | `RATE_LIMITED` | Tenant API rate limit exceeded |
