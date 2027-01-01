# Provider Integrations Guide — PINGU

PINGU connects to real external messaging providers through the unified `ChannelAdapter` interface (`src/adapters/channelAdapters.ts`) without duplicating fallback or retry logic.

---

## 1. Execution Modes (`MOCK` | `REAL` | `DISABLED`)

Each channel is controlled independently via environment variables (see [.env.example](../.env.example)):

- `PINGU_EMAIL_MODE` (`MOCK` | `REAL` | `DISABLED`, default `MOCK`)
- `PINGU_SMS_MODE` (`MOCK` | `REAL` | `DISABLED`, default `MOCK`)
- `PINGU_WHATSAPP_MODE` (`MOCK` | `REAL` | `DISABLED`, default `MOCK`)

**Strict Mode Rules:**
- **MOCK:** Uses `BaseSimulatedAdapter` for local development, demos, and deterministic automated tests.
- **REAL:** Calls the live provider REST API using `fetch` + `AbortSignal.timeout(PINGU_PROVIDER_TIMEOUT_MS)`. **PINGU never silently falls back from `REAL` to `MOCK`**—if credentials are missing, `send()` returns `AUTHENTICATION_ERROR` (`PROVIDER_MISCONFIGURED`).
- **DISABLED:** Returns `PROVIDER_OUTAGE` (`PROVIDER_DISABLED`) so fallback policies skip the channel cleanly.

---

## 2. Email — Resend (`src/adapters/resendAdapter.ts`)

- **Required Env Vars:** `RESEND_API_KEY`, `RESEND_FROM_EMAIL`
- **Optional Webhook Secret:** `RESEND_WEBHOOK_SECRET` (`whsec_...`)
- **API Behavior:** `POST https://api.resend.com/emails` with `Idempotency-Key` header. Successful `200`/`201` responses return `ACCEPTED_ASYNC` (awaiting delivery webhook confirmation rather than assuming delivery on acceptance).
- **Webhook Endpoint:** `POST /v1/webhooks/inbound/resend`
  - Verifies Svix HMAC-SHA256 signatures (`svix-id`, `svix-timestamp`, `svix-signature`) against the raw request body with a `±300s` replay window.
  - Maps `email.delivered` → `DELIVERED`; `email.bounced` / `email.complained` → `PERMANENT_RECIPIENT` failure (triggers fallback); `email.failed` → `TRANSIENT` failure.

---

## 3. SMS — Twilio (`src/adapters/twilioAdapter.ts`)

- **Required Env Vars:** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
- **Optional Public URL:** `PINGU_PUBLIC_URL` (auto-attaches `StatusCallback` pointing to `/v1/webhooks/inbound/twilio`)
- **API Behavior:** `POST https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages.json` using HTTP Basic Auth and `application/x-www-form-urlencoded`. Successful `201` responses return `ACCEPTED_ASYNC` with the Twilio `MessageSid`.
- **Error Classification:** Maps `20003`/`20005` (`AUTHENTICATION_ERROR`), `20429`/HTTP `429` (`RATE_LIMITED`), `21211`/`21408`/`21610`/`21614`/`30003`-`30006` (`PERMANENT_RECIPIENT`), insufficient balance (`PROVIDER_OUTAGE`), and timeouts (`UNKNOWN`).
- **Webhook Endpoint:** `POST /v1/webhooks/inbound/twilio`
  - Parses `application/x-www-form-urlencoded` status callbacks (`MessageSid`, `MessageStatus`, `ErrorCode`).
  - Verifies `X-Twilio-Signature` (HMAC-SHA1 over full URL + sorted form parameters) against `TWILIO_AUTH_TOKEN`.

---

## 4. WhatsApp — Meta Cloud API or Twilio (`src/adapters/whatsappAdapter.ts`, `src/adapters/twilioAdapter.ts`)

Select the WhatsApp transport using `PINGU_WHATSAPP_PROVIDER=meta` (default) or `PINGU_WHATSAPP_PROVIDER=twilio`.

### 4a. Meta WhatsApp Cloud API (`PINGU_WHATSAPP_PROVIDER=meta`)
- **Required Env Vars:** `META_WA_ACCESS_TOKEN`, `META_WA_PHONE_NUMBER_ID`
- **Optional Env Vars:** `META_WA_BUSINESS_ACCOUNT_ID`, `META_WA_APP_SECRET`, `META_WA_VERIFY_TOKEN`, `META_WA_DEFAULT_LANG` (default `en_US`)
- **API Behavior:** `POST https://graph.facebook.com/v21.0/{PHONE_NUMBER_ID}/messages`. Sends approved WhatsApp templates (`type: "template"`) when `providerTemplateId` is present, or `type: "text"` otherwise. Returns `ACCEPTED_ASYNC` with `messages[0].id` (`wamid...`).
- **Error Classification:** Maps `190`/`10`/`200` (`AUTHENTICATION_ERROR`), `130429`/`80007`/`4`/`17` (`RATE_LIMITED`), `131026`/`131030`/`131047`/`131051` (`PERMANENT_RECIPIENT`), `132000`-`132012` (`PERMANENT_CONTENT`), and timeouts (`UNKNOWN`).
- **Webhook Endpoints:**
  - `GET /v1/webhooks/inbound/meta_wa` — Handles Meta `hub.mode=subscribe` & `hub.challenge` verification using `META_WA_VERIFY_TOKEN`.
  - `POST /v1/webhooks/inbound/meta_wa` — Verifies `X-Hub-Signature-256` against raw request body using `META_WA_APP_SECRET`, and parses `entry[0].changes[0].value.statuses[0]`.

### 4b. Twilio WhatsApp Alternative (`PINGU_WHATSAPP_PROVIDER=twilio`)
Useful when you already have a Twilio account and do not have Meta Business/WhatsApp Cloud API access.
- **Required Env Vars:** `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` (shared with Twilio SMS), `TWILIO_WHATSAPP_FROM` (e.g., `whatsapp:+14155238886` for the Twilio Sandbox or an approved sender).
- **API Behavior:** Calls `POST https://api.twilio.com/2010-04-01/Accounts/{SID}/Messages.json` with `whatsapp:`-prefixed `To` and `From` addresses. Returns `ACCEPTED_ASYNC` with the Twilio `MessageSid` and supports `getStatus()` reconciliation.
- **Webhook Endpoint:** `POST /v1/webhooks/inbound/twilio_wa` (or `/v1/webhooks/inbound/whatsapp` when `PINGU_WHATSAPP_PROVIDER=twilio`) — verifies `X-Twilio-Signature` using `TWILIO_AUTH_TOKEN` and parses form-encoded status callbacks (`delivered`/`read`/`failed`/`undelivered`).
