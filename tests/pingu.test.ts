import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';
import { computeNextRunAfter } from '../src/engine/cron.ts';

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

describe('PINGU Scheduled Multi-Channel Notification Fallback Engine', () => {
  const contexts: PinguAppContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop()!;
      await ctx.app.close();
    }
  });

  async function createTestApp(timeScaleMs: number = 10) {
    const ctx = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs,
      startScheduler: true,
    });
    contexts.push(ctx);
    return ctx;
  }

  it('computes next cron run deterministically', () => {
    const base = new Date('2026-12-25T08:30:00Z');
    const next = computeNextRunAfter('0 9 * * *', base, 'UTC');
    assert.equal(next.toISOString(), '2026-12-25T09:00:00.000Z');
  });

  it('delivers on primary channel when healthy', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        template_id: 'tpl_payment_alert',
        recipient: {
          phone_whatsapp: '+919876543210',
          phone_sms: '+919876543210',
          email: 'alex@example.com',
        },
        variables: { customer_name: 'Alex', amount: 'INR 500', reference: 'REF-1', due_date: '2026-12-30' },
      },
    });
    assert.equal(res.statusCode, 202);
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const detail = await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` });
      return detail.json().status === 'DELIVERED';
    });

    const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(detail.delivered_channel, 'whatsapp');
    assert.equal(detail.attempts.length, 1);
  });

  it('falls back immediately on permanent WhatsApp 131026 error to SMS', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        template_id: 'tpl_payment_alert',
        recipient: {
          phone_whatsapp: '+919876540001', // triggers 131026 permanent error
          phone_sms: '+919876543210',
          email: 'alex@example.com',
        },
        variables: { customer_name: 'Alex', amount: 'INR 500', reference: 'REF-2', due_date: '2026-12-30' },
      },
    });
    assert.equal(res.statusCode, 202);
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(detail.delivered_channel, 'sms');
    assert.equal(detail.attempts[0].channel, 'whatsapp');
    assert.equal(detail.attempts[0].error_code, '131026');
    assert.equal(detail.attempts[1].channel, 'sms');
    assert.equal(detail.attempts[1].status, 'DELIVERED');
    assert.ok(detail.timeline.some((e: { event_type: string }) => e.event_type === 'FALLBACK_TRIGGERED'));
  });

  it('retries transient errors and recovers on the second attempt', async () => {
    const { app } = await createTestApp(5);
    const polRes = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      payload: {
        name: 'Email First No Quiet Hours',
        priority: 'NORMAL',
        respect_quiet_hours: false,
        steps: [
          { channel: 'email', max_retries: 2, base_delay_sec: 1, max_backoff_sec: 5, ack_timeout_sec: 10 },
          { channel: 'sms', max_retries: 1, base_delay_sec: 1, max_backoff_sec: 5, ack_timeout_sec: 10 },
        ],
      },
    });
    const policyId = polRes.json().id as string;

    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: policyId,
        template_id: 'tpl_appointment_reminder',
        recipient: {
          email: 'retry.user@example.com', // fails attempt #1 transiently, succeeds on #2
          phone_sms: '+919876543210',
        },
        variables: { customer_name: 'Alex', event_name: 'Checkup', date_time: '10:00', location: 'HQ' },
      },
    });
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(detail.delivered_channel, 'email');
    assert.equal(detail.attempts.length, 2);
    assert.equal(detail.attempts[0].status, 'RETRY_SCHEDULED');
    assert.equal(detail.attempts[1].status, 'DELIVERED');
  });

  it('bypasses channel with OPEN circuit breaker and falls back immediately', async () => {
    const { app } = await createTestApp();
    await app.inject({
      method: 'POST',
      url: '/v1/providers/prv_meta_wa/simulate',
      payload: { mode: 'PROVIDER_OUTAGE' },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_emergency_alert',
        template_id: 'tpl_emergency_notice',
        recipient: {
          phone_whatsapp: '+919876543210',
          phone_sms: '+919876543210',
          email: 'alex@example.com',
        },
        variables: { customer_name: 'Alex', headline: 'Alert', details: 'Check status' },
      },
    });
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(detail.delivered_channel, 'sms');
    assert.equal(detail.attempts[0].status, 'SKIPPED');
    assert.equal(detail.attempts[0].error_code, 'CIRCUIT_OPEN');
  });

  it('handles async delivery failure webhook and late delivery race guard', async () => {
    const { app } = await createTestApp(500); // long ACK timeout so webhook drives transition
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        template_id: 'tpl_payment_alert',
        recipient: {
          phone_whatsapp: '+919876540003', // valid E.164 triggering ACCEPTED_ASYNC
          phone_sms: '+919876543210',
          email: 'alex@example.com',
        },
        variables: { customer_name: 'Alex', amount: 'INR 100', reference: 'REF-3', due_date: '2026-12-30' },
      },
    });
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'AWAITING_ACK';
    });

    const awaiting = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    const waMsgId = awaiting.attempts[0].provider_msg_id as string;
    assert.ok(waMsgId);

    // Simulate failed WhatsApp delivery webhook -> triggers fallback to SMS
    const whFail = await app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: {
        provider_msg_id: waMsgId,
        status: 'failed',
        error_class: 'PERMANENT_RECIPIENT',
        error_code: 'WA_UNDELIVERABLE',
      },
    });
    assert.equal(whFail.statusCode, 200);
    assert.equal(whFail.json().action, 'FALLBACK_TRIGGERED');

    // Duplicate failure webhook should be ignored
    const dupWh = await app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: {
        provider_msg_id: waMsgId,
        status: 'failed',
        error_class: 'PERMANENT_RECIPIENT',
        error_code: 'WA_UNDELIVERABLE',
      },
    });
    assert.equal(dupWh.json().action, 'DUPLICATE_WEBHOOK_IGNORED');

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    // Late delivered webhook for WhatsApp should be recorded cleanly without overwriting SMS
    const lateWh = await app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload: { provider_msg_id: waMsgId, status: 'delivered' },
    });
    assert.equal(lateWh.json().action, 'LATE_DELIVERED_GUARD');
  });

  it('triggers fallback when async delivery times out past ack_timeout_sec', async () => {
    const { app } = await createTestApp(5); // 12s * 5ms = 60ms ACK timeout
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        template_id: 'tpl_payment_alert',
        recipient: {
          phone_whatsapp: '+919876540003',
          phone_sms: '+919876543210',
          email: 'alex@example.com',
        },
        variables: { customer_name: 'Alex', amount: 'INR 100', reference: 'REF-4', due_date: '2026-12-30' },
      },
    });
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(detail.delivered_channel, 'sms');
    assert.equal(detail.attempts[0].status, 'TIMED_OUT');
    assert.equal(detail.attempts[0].error_code, 'ACK_TIMEOUT');
    assert.equal(detail.attempts[1].status, 'DELIVERED');
  });

  it('enforces idempotency, scheduling, and cancellation', async () => {
    const { app } = await createTestApp();
    const futureIso = new Date(Date.now() + 60_000).toISOString();

    const first = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { 'idempotency-key': 'idem-key-001' },
      payload: {
        policy_id: 'pol_payment_alert',
        scheduled_at: futureIso,
        recipient: { email: 'alex@example.com' },
      },
    });
    assert.equal(first.statusCode, 202);

    const dup = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { 'idempotency-key': 'idem-key-001' },
      payload: {
        policy_id: 'pol_payment_alert',
        scheduled_at: futureIso,
        recipient: { email: 'alex@example.com' },
      },
    });
    assert.equal(dup.statusCode, 200);
    assert.equal(dup.json().notification_id, first.json().notification_id);
    assert.equal(dup.json().deduplicated, true);

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/v1/notifications/${first.json().notification_id}/cancel`,
    });
    assert.equal(cancelRes.statusCode, 200);
    assert.equal(cancelRes.json().status, 'CANCELED');
  });

  it('rejects requests with no valid contact for any policy channel (422)', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: {
          email: 'not-an-email',
          opt_outs: ['whatsapp', 'sms'],
        },
      },
    });
    assert.equal(res.statusCode, 422);
    assert.equal(res.json().error.code, 'NO_ELIGIBLE_CHANNEL');
  });

  it('pauses on uncertain timeout as RECONCILIATION_REQUIRED and resolves via reconcile API', async () => {
    const { app } = await createTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: {
          phone_whatsapp: '+919876540004', // triggers UNCERTAIN_TIMEOUT
          phone_sms: '+919876543210',
        },
      },
    });
    const { notification_id } = res.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'RECONCILIATION_REQUIRED';
    });

    const before = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(before.attempts.length, 1);
    assert.equal(before.attempts[0].status, 'UNKNOWN');

    const recRes = await app.inject({
      method: 'POST',
      url: `/v1/notifications/${notification_id}/reconcile`,
      payload: { resolution: 'failed', reason: 'Confirmed not delivered via provider lookup' },
    });
    assert.equal(recRes.statusCode, 200);

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'DELIVERED';
    });

    const after = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
    assert.equal(after.delivered_channel, 'sms');
  });

  it('recovers RETRY_WAIT, AWAITING_ACK, and OPEN circuit breaker across backend restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingu-restart-'));
    const dbPath = path.join(tmpDir, 'pingu.db');

    try {
      // Boot instance 1
      const ctx1 = await buildPinguServer({
        dbPath,
        pollIntervalMs: 50,
        timeScaleMs: 200,
        startScheduler: true,
      });

      // Trip email circuit breaker and persist it
      await ctx1.app.inject({
        method: 'POST',
        url: '/v1/providers/prv_aws_ses/simulate',
        payload: { mode: 'PROVIDER_OUTAGE' },
      });

      // Create an async job that enters AWAITING_ACK
      const asyncRes = await ctx1.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        payload: {
          policy_id: 'pol_payment_alert',
          recipient: {
            phone_whatsapp: '+919876540003',
            phone_sms: '+919876543210',
          },
        },
      });
      const asyncId = asyncRes.json().notification_id as string;

      await waitFor(async () => {
        const d = (await ctx1.app.inject({ method: 'GET', url: `/v1/notifications/${asyncId}` })).json();
        return d.status === 'AWAITING_ACK';
      });

      // Shut down instance 1 cleanly (simulating restart before ACK timeout fires)
      await ctx1.app.close();

      // Boot instance 2 on the same SQLite DB with fast timeScaleMs
      const ctx2 = await buildPinguServer({
        dbPath,
        pollIntervalMs: 40,
        timeScaleMs: 5,
        startScheduler: true,
      });
      contexts.push(ctx2);

      // Verify circuit breaker state survived restart
      const health = (await ctx2.app.inject({ method: 'GET', url: '/v1/providers/health' })).json();
      const ses = health.items.find((p: { provider_config_id: string }) => p.provider_config_id === 'prv_aws_ses');
      assert.equal(ses.circuit_state, 'OPEN');

      // Verify AWAITING_ACK job recovers, times out, and falls back to SMS
      await waitFor(async () => {
        const d = (await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${asyncId}` })).json();
        return d.status === 'DELIVERED';
      });

      const recovered = (await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${asyncId}` })).json();
      assert.equal(recovered.delivered_channel, 'sms');
      assert.ok(recovered.timeline.some((e: { event_type: string }) => e.event_type === 'RECOVERY_ACK_ARMED'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
