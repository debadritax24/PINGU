import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { CHANNEL_ADAPTERS } from '../src/adapters/channelAdapters.ts';
import { ResendEmailAdapter, verifyResendSvixSignature } from '../src/adapters/resendAdapter.ts';
import { TwilioSmsAdapter } from '../src/adapters/twilioAdapter.ts';
import { MetaWhatsAppAdapter } from '../src/adapters/whatsappAdapter.ts';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';
import { ProviderCircuitBreaker } from '../src/engine/circuitBreaker.ts';
import {
  computeNextQuietHoursEnd,
  computeNextRunAfter,
  getZonedParts,
  parseCronExpression,
} from '../src/engine/cron.ts';
import type { OutboundWebhookEvent } from '../src/engine/orchestrator.ts';

const DEV_AUTH = { authorization: 'Bearer pingu_dev_key' };

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs: number = 3000
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe('Comprehensive Bug Hunt Regression Tests', () => {
  const contexts: PinguAppContext[] = [];
  const savedEnv = { ...process.env };

  afterEach(async () => {
    while (contexts.length > 0) {
      await contexts.pop()!.app.close();
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  it('fixes Resend substring error matching, Svix v1 prefix, and non-terminal sent webhooks', async () => {
    process.env['PINGU_EMAIL_MODE'] = 'REAL';
    process.env['RESEND_API_KEY'] = 're_test';
    process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

    const resend = new ResendEmailAdapter(CHANNEL_ADAPTERS.email, (async () =>
      new Response(JSON.stringify({ name: 'validation_error', message: 'Invalid token supplied' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof globalThis.fetch);

    const errRes = await resend.send(
      { channel: 'email', to: 'user@example.com', body: 'Hello' },
      'NORMAL',
      1
    );
    assert.equal(errRes.outcome, 'ERROR');
    if (errRes.outcome === 'ERROR') {
      assert.equal(errRes.errorClass, 'INVALID_REQUEST');
    }

    // Svix rejects non-v1 prefix
    const rawSecret = Buffer.from('svix_key_123').toString('base64');
    const ts = String(Math.floor(Date.now() / 1000));
    const body = '{"type":"email.delivered","data":{"email_id":"em_1"}}';
    const sig = crypto
      .createHmac('sha256', Buffer.from(rawSecret, 'base64'))
      .update(`msg_1.${ts}.${body}`)
      .digest('base64');
    assert.equal(
      verifyResendSvixSignature(
        { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': `v0,${sig}` },
        body,
        `whsec_${rawSecret}`
      ).ok,
      false
    );
    assert.equal(
      verifyResendSvixSignature(
        { 'svix-id': 'msg_1', 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` },
        body,
        `whsec_${rawSecret}`
      ).ok,
      true
    );

    // Non-terminal webhooks map to pending
    assert.equal(
      resend.parseWebhook({ type: 'email.sent', data: { email_id: 'em_1' } }).status,
      'pending'
    );
    assert.equal(
      resend.parseWebhook({ type: 'email.delivery_delayed', data: { email_id: 'em_1' } }).status,
      'pending'
    );

    const twilio = new TwilioSmsAdapter(CHANNEL_ADAPTERS.sms);
    for (const st of ['queued', 'sending', 'sent']) {
      assert.equal(
        twilio.parseWebhook({ MessageSid: 'SM_1', MessageStatus: st }).status,
        'pending'
      );
    }

    const wa = new MetaWhatsAppAdapter(CHANNEL_ADAPTERS.whatsapp);
    const waSent = wa.parseWebhook({
      entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.1', status: 'sent' }] } }] }],
    });
    assert.equal(waSent.providerMsgId, 'wamid.1');
    assert.equal(waSent.status, 'pending');
  });

  it('orders Meta WhatsApp template params by placeholder order, accepts parenthesized phones, and falls back template variants', () => {
    const wa = new MetaWhatsAppAdapter(CHANNEL_ADAPTERS.whatsapp);
    const rendered = wa.renderPayload(
      { phone_whatsapp: '+1 (555) 123-4567' },
      {
        variables: { customer_name: 'Alice', amount: 'INR 500', unused: 'ignored' },
      },
      {
        id: 'tpl_1',
        tenant_id: 'ten_default_pingu',
        slug: 's',
        name: 'S',
        created_at: '2026-01-01T00:00:00Z',
        channel_variants: {
          whatsapp: {
            provider_template_id: 'wa_pay',
            body: 'Pay {{amount}} for {{customer_name}}',
          },
        },
      }
    );
    assert.deepEqual(rendered.templateParams, ['INR 500', 'Alice']);

    // Parenthesized phone validation
    assert.equal(CHANNEL_ADAPTERS.sms.validateContact('+1 (555) 123-4567').valid, true);

    // Fallback to email body from template when sms variant is omitted
    const smsRendered = CHANNEL_ADAPTERS.sms.renderPayload(
      { phone_sms: '+1 (555) 123-4567' },
      { variables: { name: 'Bob' } },
      {
        id: 'tpl_2',
        tenant_id: 'ten_default_pingu',
        slug: 's2',
        name: 'S2',
        created_at: '2026-01-01T00:00:00Z',
        channel_variants: {
          email: { subject: 'Sub', body: 'Hello {{name}} from template' },
        },
      }
    );
    assert.equal(smsRendered.body, 'Hello Bob from template');
  });

  it('validates cron syntax, Sunday=7, DOM||DOW semantics, and rejects impossible dates without freezing', () => {
    assert.throws(() => parseCronExpression('-5 * * * *'));
    assert.throws(() => parseCronExpression('*/20/99 * * * *'));

    // Sunday = 7 normalized to 0
    const sun = parseCronExpression('0 9 * * 7');
    assert.equal(sun.daysOfWeek.has(0), true);
    assert.equal(sun.daysOfWeek.has(7), false);

    // DOM || DOW: 15th of month OR Monday
    // 2026-12-28 is a Monday; 2026-12-15 is a Tuesday
    const mondayRun = computeNextRunAfter('0 9 15 * 1', new Date('2026-12-28T08:00:00Z'), 'UTC');
    assert.equal(mondayRun.toISOString(), '2026-12-28T09:00:00.000Z');

    // Impossible Feb 31 must fail in < 50ms (was 40s freeze)
    const t0 = Date.now();
    assert.throws(() => computeNextRunAfter('0 0 31 2 *', new Date('2026-01-01T00:00:00Z'), 'UTC'));
    assert.ok(Date.now() - t0 < 50, 'Impossible cron date took too long');

    // Non-leap year Feb 29 within 366 days must also finish fast (< 50ms)
    const t1 = Date.now();
    assert.throws(() => computeNextRunAfter('0 0 29 2 *', new Date('2026-01-01T00:00:00Z'), 'UTC'));
    assert.ok(Date.now() - t1 < 50, 'Feb 29 scan took too long');
  });

  it('prevents late delivered webhook resurrection of terminal jobs and clears Step 2 ack timers', async () => {
    const ctx = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs: 500,
    });
    contexts.push(ctx);

    // Create async WhatsApp -> Email job
    const pol = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: DEV_AUTH,
      payload: {
        name: 'WA -> Email Async',
        steps: [
          { channel: 'whatsapp', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 10 },
          { channel: 'email', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 10 },
        ],
      },
    });
    const policyId = pol.json().id as string;

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: policyId,
        recipient: {
          phone_whatsapp: '+919876540003',
          email: 'bounce@example.com',
        },
      },
    });
    const jobId = createRes.json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'AWAITING_ACK';
    });

    const awaiting = (
      await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
    ).json();
    const waMsgId = awaiting.attempts[0].provider_msg_id as string;

    // Non-terminal "sent" webhook must be ignored cleanly
    const sentWh = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: {
        entry: [{ changes: [{ value: { statuses: [{ id: waMsgId, status: 'sent' }] } }] }],
      },
    });
    assert.equal(sentWh.statusCode, 200);
    assert.equal(sentWh.json().action, 'NON_TERMINAL_IGNORED');

    // Fail Step 1 -> Step 2 (email bounce) fails -> job becomes terminal FAILED
    await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: { provider_msg_id: waMsgId, status: 'failed', error_class: 'PERMANENT_RECIPIENT' },
    });

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'FAILED';
    });

    // Late delivered webhook for Step 1 must NOT resurrect FAILED job to DELIVERED
    const lateWh = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: { provider_msg_id: waMsgId, status: 'delivered' },
    });
    assert.equal(lateWh.statusCode, 200);
    assert.equal(lateWh.json().action, 'LATE_DELIVERED_GUARD');

    const finalJob = (
      await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
    ).json();
    assert.equal(finalJob.status, 'FAILED');
    assert.equal(finalJob.delivered_channel, null);
  });

  it('handles quiet hours in Asia/Kolkata, concurrent idempotency, treat_unacked_as_failure=false, and transient webhook retries', async () => {
    const events: OutboundWebhookEvent[] = [];
    const ctx = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs: 5,
      onOutboundEvent: (ev) => {
        events.push(ev);
      },
    });
    contexts.push(ctx);

    // 1. Quiet hours in Asia/Kolkata (+05:30): 07:10 IST = 01:40 UTC -> should defer to 08:00 IST (02:30 UTC)
    const ist0710 = new Date('2026-12-29T01:40:00.000Z');
    const deferred = computeNextQuietHoursEnd(ist0710, 'Asia/Kolkata');
    const zoned = getZonedParts(deferred, 'Asia/Kolkata');
    assert.equal(zoned.hour, 8);
    assert.equal(zoned.minute, 0);

    // 2. Concurrent idempotency_key calls must not throw 500
    const [r1, r2] = await Promise.all([
      ctx.orchestrator.scheduleNotification({
        idempotency_key: 'race-idem-1',
        policy_id: 'pol_payment_alert',
        scheduled_at: new Date(Date.now() + 60_000).toISOString(),
        recipient: { email: 'race@example.com' },
      }),
      ctx.orchestrator.scheduleNotification({
        idempotency_key: 'race-idem-1',
        policy_id: 'pol_payment_alert',
        scheduled_at: new Date(Date.now() + 60_000).toISOString(),
        recipient: { email: 'race@example.com' },
      }),
    ]);
    assert.equal(r1.job.id, r2.job.id);

    // 3. treat_unacked_as_failure: false emits outbound delivered webhook on ACK timeout
    const polNoFail = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: DEV_AUTH,
      payload: {
        name: 'Assume Delivered',
        treat_unacked_as_failure: false,
        steps: [
          { channel: 'whatsapp', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 3 },
        ],
      },
    });
    const noFailId = (
      await ctx.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: DEV_AUTH,
        payload: {
          policy_id: polNoFail.json().id,
          recipient: { phone_whatsapp: '+919876540003' },
        },
      })
    ).json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${noFailId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'DELIVERED';
    });
    await waitFor(() =>
      events.some((e) => e.event_type === 'notification.delivered' && e.data['notification_id'] === noFailId)
    );

    // 4. PATCH /v1/notifications/:id reschedules SCHEDULED notification
    const future1 = new Date(Date.now() + 60_000).toISOString();
    const future2 = new Date(Date.now() + 120_000).toISOString();
    const schedJob = (
      await ctx.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: DEV_AUTH,
        payload: {
          policy_id: 'pol_payment_alert',
          scheduled_at: future1,
          recipient: { email: 'sched@example.com' },
        },
      })
    ).json();
    const patchRes = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/notifications/${schedJob.notification_id}`,
      headers: DEV_AUTH,
      payload: { scheduled_at: future2 },
    });
    assert.equal(patchRes.statusCode, 200);
    assert.equal(patchRes.json().scheduled_at, future2);

    // 5. Transient async webhook failure triggers same-channel retry
    const retryPol = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: DEV_AUTH,
      payload: {
        name: 'Async Retry Policy',
        steps: [
          { channel: 'whatsapp', max_retries: 1, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 100 },
        ],
      },
    });
    const retryJobId = (
      await ctx.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: DEV_AUTH,
        payload: {
          policy_id: retryPol.json().id,
          recipient: { phone_whatsapp: '+919876540003' },
        },
      })
    ).json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'AWAITING_ACK';
    });
    const att1MsgId = (
      await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}`, headers: DEV_AUTH })
    ).json().attempts[0].provider_msg_id as string;

    const whRetry = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: { provider_msg_id: att1MsgId, status: 'failed', error_class: 'TRANSIENT' },
    });
    assert.equal(whRetry.json().action, 'RETRY_SCHEDULED');

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}`, headers: DEV_AUTH })
      ).json();
      return d.attempts.length >= 2;
    });
  });

  it('enforces single HALF_OPEN probe, non-mutating getHealthStatuses, and validates query/body params', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    // Circuit breaker HALF_OPEN single probe & PROVIDER_OUTAGE opened_until=null
    const cb = new ProviderCircuitBreaker({ db: ctx.db, failureThresholdCount: 2, cooldownMs: 50 });
    const t0 = 1_000_000;
    cb.recordFailure('prv_aws_ses', true, t0);
    cb.recordFailure('prv_aws_ses', true, t0 + 1);
    assert.equal(cb.tryAcquireDispatch('prv_aws_ses', t0 + 10), false);

    // getHealthStatuses must NOT mutate DB when cooldown passed
    const readOnlyHalf = cb
      .getHealthStatuses(ctx.db.listProviders(), t0 + 60)
      .find((p) => p.provider_config_id === 'prv_aws_ses');
    assert.equal(readOnlyHalf?.circuit_state, 'HALF_OPEN');
    assert.equal(ctx.db.getProviderHealth('prv_aws_ses')?.circuit_state, 'OPEN');

    // Only 1 concurrent probe allowed when HALF_OPEN
    assert.equal(cb.tryAcquireDispatch('prv_aws_ses', t0 + 60), true);
    assert.equal(cb.tryAcquireDispatch('prv_aws_ses', t0 + 61), false);
    cb.recordSuccess('prv_aws_ses', t0 + 62);
    assert.equal(cb.tryAcquireDispatch('prv_aws_ses', t0 + 63), true);

    cb.setSimulationMode('prv_aws_ses', 'PROVIDER_OUTAGE');
    const outageHealth = cb
      .getHealthStatuses(ctx.db.listProviders(), Date.now())
      .find((p) => p.provider_config_id === 'prv_aws_ses');
    assert.equal(outageHealth?.opened_until, null);

    // Query & body validation (no 500s on limit=abc or invalid expires_at)
    const badNotifLimit = await ctx.app.inject({
      method: 'GET',
      url: '/v1/notifications?limit=abc',
      headers: DEV_AUTH,
    });
    assert.equal(badNotifLimit.statusCode, 400);

    const badLogsLimit = await ctx.app.inject({
      method: 'GET',
      url: '/v1/logs?limit=abc',
      headers: DEV_AUTH,
    });
    assert.equal(badLogsLimit.statusCode, 400);

    const badExpires = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        expires_at: 'not-a-timestamp',
        recipient: { email: 'a@b.com' },
      },
    });
    assert.equal(badExpires.statusCode, 400);
  });

  it('fixes analytics metrics, busy_timeout, and active-job policy update safety', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    // PRAGMA busy_timeout = 5000
    const timeoutRow = ctx.db.db.prepare('PRAGMA busy_timeout').get() as { timeout: number };
    assert.equal(timeoutRow.timeout, 5000);

    // Empty database -> delivery_success_rate_pct === 0
    const emptySummary = ctx.db.getAnalyticsSummary();
    assert.equal(emptySummary.delivery_success_rate_pct, 0);

    // Seed 20 days of jobs -> daily_volume must return latest 14 days ascending
    for (let day = 1; day <= 20; day++) {
      const dd = String(day).padStart(2, '0');
      const createdAt = `2026-11-${dd}T10:00:00.000Z`;
      ctx.db.insertJob({
        id: `ntf_day_${dd}`,
        tenant_id: 'ten_default_pingu',
        idempotency_key: null,
        policy_id: 'pol_payment_alert',
        template_id: null,
        recurring_schedule_id: null,
        recipient: { email: 'u@example.com' },
        payload: { variables: {} },
        metadata: {},
        status: 'DELIVERED',
        current_step_index: 0,
        current_retry: 0,
        delivered_channel: 'email',
        failure_reason: null,
        last_error: null,
        scheduled_at: createdAt,
        next_retry_at: null,
        ack_deadline_at: null,
        lease_owner: null,
        lease_expires_at: null,
        expires_at: null,
        completed_at: createdAt,
        created_at: createdAt,
        updated_at: createdAt,
      });
    }

    // Opt-out skipped step 0 delivered on step 1 must NOT count as fallback_rescued_count
    ctx.db.insertJob({
      id: 'ntf_optout_skip',
      tenant_id: 'ten_default_pingu',
      idempotency_key: null,
      policy_id: 'pol_payment_alert',
      template_id: null,
      recurring_schedule_id: null,
      recipient: { phone_sms: '+15550001001', opt_outs: ['whatsapp'] },
      payload: { variables: {} },
      metadata: {},
      status: 'DELIVERED',
      current_step_index: 1,
      current_retry: 0,
      delivered_channel: 'sms',
      failure_reason: null,
      last_error: null,
      scheduled_at: '2026-11-20T10:00:00.000Z',
      next_retry_at: null,
      ack_deadline_at: null,
      lease_owner: null,
      lease_expires_at: null,
      expires_at: null,
      completed_at: '2026-11-20T10:00:01.000Z',
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:01.000Z',
    });
    ctx.db.insertAttempt({
      id: 'att_skip_0',
      job_id: 'ntf_optout_skip',
      step_order: 0,
      attempt_number: 1,
      channel: 'whatsapp',
      provider_config_id: 'prv_meta_wa',
      provider_name: 'meta_wa',
      provider_msg_id: null,
      status: 'SKIPPED',
      error_class: 'PERMANENT_RECIPIENT',
      error_code: 'RECIPIENT_OPTED_OUT',
      error_message: 'Skipped',
      latency_ms: 0,
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:00.000Z',
    });
    ctx.db.insertAttempt({
      id: 'att_skip_1',
      job_id: 'ntf_optout_skip',
      step_order: 1,
      attempt_number: 1,
      channel: 'sms',
      provider_config_id: 'prv_twilio_sms',
      provider_name: 'twilio',
      provider_msg_id: 'sm_1',
      status: 'DELIVERED',
      error_class: null,
      error_code: null,
      error_message: null,
      latency_ms: 10,
      created_at: '2026-11-20T10:00:01.000Z',
      updated_at: '2026-11-20T10:00:01.000Z',
    });

    // Retry double-counting guard: 1 retry = retry_attempts === 1
    ctx.db.insertAttempt({
      id: 'att_ret_1',
      job_id: 'ntf_day_20',
      step_order: 0,
      attempt_number: 1,
      channel: 'email',
      provider_config_id: 'prv_aws_ses',
      provider_name: 'aws_ses',
      provider_msg_id: null,
      status: 'RETRY_SCHEDULED',
      error_class: 'TRANSIENT',
      error_code: '503',
      error_message: 'tmp',
      latency_ms: 5,
      created_at: '2026-11-20T10:00:00.000Z',
      updated_at: '2026-11-20T10:00:00.000Z',
    });
    ctx.db.insertAttempt({
      id: 'att_ret_2',
      job_id: 'ntf_day_20',
      step_order: 0,
      attempt_number: 2,
      channel: 'email',
      provider_config_id: 'prv_aws_ses',
      provider_name: 'aws_ses',
      provider_msg_id: 'em_ok',
      status: 'DELIVERED',
      error_class: null,
      error_code: null,
      error_message: null,
      latency_ms: 10,
      created_at: '2026-11-20T10:00:01.000Z',
      updated_at: '2026-11-20T10:00:01.000Z',
    });

    const summary = ctx.db.getAnalyticsSummary();
    assert.equal(summary.daily_volume.length, 14);
    assert.equal(summary.daily_volume[0]?.day, '2026-11-07');
    assert.equal(summary.daily_volume[13]?.day, '2026-11-20');
    assert.equal(summary.fallback_rescued_count, 0);
    assert.equal(summary.retry_attempts, 1);

    // Policy step update rejected with 409 while active job exists
    await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        scheduled_at: new Date(Date.now() + 60_000).toISOString(),
        recipient: { email: 'active@example.com' },
      },
    });
    const conflictPatch = await ctx.app.inject({
      method: 'PATCH',
      url: '/v1/policies/pol_payment_alert',
      headers: DEV_AUTH,
      payload: {
        steps: [{ channel: 'email', max_retries: 1, base_delay_sec: 1, max_backoff_sec: 5, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(conflictPatch.statusCode, 409);
  });

  it('runs Simulator scenarios G and H end-to-end', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', pollIntervalMs: 40, timeScaleMs: 5 });
    contexts.push(ctx);

    const gRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/simulator/run',
      headers: DEV_AUTH,
      payload: { scenario_id: 'G_RESTART_RECOVERY' },
    });
    assert.equal(gRes.statusCode, 202);
    const gId = gRes.json().notification_id as string;
    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${gId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'DELIVERED';
    });

    const hRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/simulator/run',
      headers: DEV_AUTH,
      payload: { scenario_id: 'H_CIRCUIT_BREAKER_RECOVERY' },
    });
    assert.equal(hRes.statusCode, 202);
    const { notification_id: hId, recovery_job_id: recId } = hRes.json() as {
      notification_id: string;
      recovery_job_id: string;
    };
    assert.ok(recId);

    await waitFor(async () => {
      const d1 = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${hId}`, headers: DEV_AUTH })
      ).json();
      const d2 = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${recId}`, headers: DEV_AUTH })
      ).json();
      return d1.status === 'DELIVERED' && d2.status === 'DELIVERED';
    });
  });

  it('deduplicates webhooks across provider aliases, resolves UNKNOWN on delayed failure, and throttles reconcilePendingJobs', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', pollIntervalMs: 5000, timeScaleMs: 5 });
    contexts.push(ctx);

    await ctx.app.inject({
      method: 'POST',
      url: '/v1/providers/prv_aws_ses/simulate',
      headers: DEV_AUTH,
      payload: { mode: 'UNCERTAIN_TIMEOUT' },
    });

    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_sim_email_sms_wa',
        recipient: { email: 'delayed@example.com', phone_sms: '+919876543210' },
      },
    });
    const jobId = createRes.json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'RECONCILIATION_REQUIRED';
    });

    const attempt = ctx.db.getLatestAwaitingAttempt(jobId)!;
    ctx.db.updateAttempt(attempt.id, { provider_msg_id: 'em_unc_1', updated_at: new Date().toISOString() });

    // Throttle prevents repeated provider status lookups within cooldownMs
    const { CHANNEL_ADAPTERS } = await import('../src/adapters/channelAdapters.ts');
    const origGetStatus = CHANNEL_ADAPTERS.email.getStatus;
    let calls = 0;
    CHANNEL_ADAPTERS.email.getStatus = async () => {
      calls += 1;
      return 'pending';
    };
    try {
      await ctx.orchestrator.reconcilePendingJobs({ cooldownMs: 60_000 });
      await ctx.orchestrator.reconcilePendingJobs({ cooldownMs: 60_000 });
      assert.equal(calls, 1);
    } finally {
      CHANNEL_ADAPTERS.email.getStatus = origGetStatus;
    }

    // Delayed failure webhook resolves UNKNOWN attempt and falls back to SMS
    const failWh = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/resend',
      payload: {
        event_id: 'evt_alias_test_1',
        provider_msg_id: 'em_unc_1',
        status: 'failed',
        error_class: 'PERMANENT_RECIPIENT',
      },
    });
    assert.equal(failWh.statusCode, 200);
    assert.equal(failWh.json().action, 'FALLBACK_TRIGGERED');

    // Same event sent via alias /email must be deduplicated against canonical "resend"
    const dupAlias = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/email',
      payload: {
        event_id: 'evt_alias_test_1',
        provider_msg_id: 'em_unc_1',
        status: 'failed',
        error_class: 'PERMANENT_RECIPIENT',
      },
    });
    assert.equal(dupAlias.statusCode, 200);
    assert.equal(dupAlias.json().action, 'DUPLICATE_WEBHOOK_IGNORED');

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'DELIVERED' && d.delivered_channel === 'sms';
    });
  });

  it('validates policy bounds, credential allowlists, sim modes, escapes /metrics, and supports missing CRUD endpoints', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', pollIntervalMs: 5000, timeScaleMs: 5 });
    contexts.push(ctx);

    // Reject invalid policy priority and out-of-range retries
    const badPri = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: DEV_AUTH,
      payload: {
        name: 'Bad Priority',
        priority: 'INVALID',
        steps: [{ channel: 'email', max_retries: 1, base_delay_sec: 5, max_backoff_sec: 10, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(badPri.statusCode, 400);

    const badRetries = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: DEV_AUTH,
      payload: {
        name: 'Negative Retries',
        steps: [{ channel: 'email', max_retries: -1, base_delay_sec: 5, max_backoff_sec: 10, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(badRetries.statusCode, 400);

    // Reject unknown credential keys and unknown simulation modes
    const badCred = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/providers/email/credentials',
      headers: DEV_AUTH,
      payload: { credentials: { arbitrary_key: 'evil' } },
    });
    assert.equal(badCred.statusCode, 400);

    const badSim = await ctx.app.inject({
      method: 'POST',
      url: '/v1/providers/email/simulate',
      headers: DEV_AUTH,
      payload: { mode: 'BOGUS_MODE' },
    });
    assert.equal(badSim.statusCode, 400);

    // Escape Prometheus /metrics label values against injection
    await ctx.app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: DEV_AUTH,
      payload: { channel: 'email', provider_name: 'bad"} 99\npingu_evil 1' },
    });
    const metricsRes = await ctx.app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(metricsRes.statusCode, 200);
    assert.ok(!metricsRes.body.includes('\npingu_evil 1'));
    assert.ok(metricsRes.body.includes('bad\\"} 99\\npingu_evil 1'));

    // GET /v1/policies/:id & GET /v1/templates/:id
    const getPol = await ctx.app.inject({ method: 'GET', url: '/v1/policies/pol_payment_alert', headers: DEV_AUTH });
    assert.equal(getPol.statusCode, 200);
    const getTpl = await ctx.app.inject({ method: 'GET', url: '/v1/templates/tpl_payment_alert', headers: DEV_AUTH });
    assert.equal(getTpl.statusCode, 200);

    // Notification attempts & duplicate endpoints
    const srcJob = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: { policy_id: 'pol_sim_email_sms_wa', recipient: { email: 'dup@example.com' } },
    });
    const srcId = srcJob.json().notification_id as string;
    const atts = await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${srcId}/attempts`, headers: DEV_AUTH });
    assert.equal(atts.statusCode, 200);
    assert.ok(Array.isArray(atts.json().items));

    const dup = await ctx.app.inject({ method: 'POST', url: `/v1/notifications/${srcId}/duplicate`, headers: DEV_AUTH });
    assert.equal(dup.statusCode, 202);
    assert.notEqual(dup.json().notification_id, srcId);

    // Schedules: ineligible recipient -> 422; valid create -> GET/PATCH/DELETE lifecycle
    const badSched = await ctx.app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: DEV_AUTH,
      payload: {
        name: 'Bad Contact',
        policy_id: 'pol_payment_alert',
        cron_expression: '0 9 * * *',
        recipient: { email: 'not-an-email' },
      },
    });
    assert.equal(badSched.statusCode, 422);

    const goodSched = await ctx.app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: DEV_AUTH,
      payload: {
        name: 'Daily Digest',
        policy_id: 'pol_payment_alert',
        cron_expression: '0 9 * * *',
        recipient: { email: 'ops@example.com' },
      },
    });
    assert.equal(goodSched.statusCode, 201);
    const schedId = goodSched.json().id as string;

    assert.equal(
      (await ctx.app.inject({ method: 'GET', url: `/v1/schedules/${schedId}`, headers: DEV_AUTH })).statusCode,
      200
    );
    const patchedSched = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/schedules/${schedId}`,
      headers: DEV_AUTH,
      payload: { name: 'Updated Daily Digest', cron_expression: '30 10 * * 1-5' },
    });
    assert.equal(patchedSched.statusCode, 200);
    assert.equal(patchedSched.json().name, 'Updated Daily Digest');
    assert.equal(patchedSched.json().cron_expression, '30 10 * * 1-5');

    const delSched = await ctx.app.inject({
      method: 'DELETE',
      url: `/v1/schedules/${schedId}`,
      headers: DEV_AUTH,
    });
    assert.equal(delSched.statusCode, 200);
    assert.equal(delSched.json().deleted, true);
  });
});
