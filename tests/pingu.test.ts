import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { InjectOptions } from 'fastify';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';
import { computeNextRunAfter } from '../src/engine/cron.ts';

const DEV_AUTH = { authorization: 'Bearer pingu_dev_key' };

function withAuth(app: PinguAppContext['app']) {
  const original = app.inject.bind(app);
  app.inject = ((opts: InjectOptions | string) => {
    if (typeof opts === 'string') {
      return original({ method: 'GET', url: opts, headers: DEV_AUTH });
    }
    return original({
      ...opts,
      headers: { ...DEV_AUTH, ...(opts.headers ?? {}) },
    });
  }) as typeof app.inject;
  return original;
}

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

  async function createTestApp(timeScaleMs: number = 10, rateLimitMax?: number) {
    const ctx = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs,
      startScheduler: true,
      rateLimitMax,
    });
    const rawInject = withAuth(ctx.app);
    contexts.push(ctx);
    return { ...ctx, rawInject };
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
      withAuth(ctx1.app);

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
      withAuth(ctx2.app);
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

  it('enforces Bearer API key authentication, RBAC roles, key rotation, and revocation', async () => {
    const { app, rawInject } = await createTestApp();

    // Missing token -> 401
    const unauth = await rawInject({ method: 'GET', url: '/v1/notifications' });
    assert.equal(unauth.statusCode, 401);
    assert.equal(unauth.json().error.code, 'UNAUTHORIZED');

    // Invalid token -> 401
    const badAuth = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: 'Bearer invalid_secret_123' },
    });
    assert.equal(badAuth.statusCode, 401);

    // Create VIEWER key using ADMIN key
    const viewerRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/keys',
      payload: { name: 'Readonly Observer', role: 'VIEWER' },
    });
    assert.equal(viewerRes.statusCode, 201);
    const { api_key: viewerKey, record: viewerRec } = viewerRes.json() as {
      api_key: string;
      record: { id: string };
    };

    // VIEWER can read but cannot mutate
    const viewerGet = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${viewerKey}` },
    });
    assert.equal(viewerGet.statusCode, 200);

    const viewerPost = await rawInject({
      method: 'POST',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${viewerKey}` },
      payload: { policy_id: 'pol_payment_alert', recipient: { email: 'a@b.com' } },
    });
    assert.equal(viewerPost.statusCode, 403);
    assert.equal(viewerPost.json().error.code, 'FORBIDDEN');

    // Rotate key -> old key stops working, new key works
    const rotRes = await app.inject({
      method: 'POST',
      url: `/v1/auth/keys/${viewerRec.id}/rotate`,
    });
    assert.equal(rotRes.statusCode, 200);
    const { api_key: rotatedKey, record: rotatedRec } = rotRes.json() as {
      api_key: string;
      record: { id: string };
    };

    const oldKeyRes = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${viewerKey}` },
    });
    assert.equal(oldKeyRes.statusCode, 401);

    const newKeyRes = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${rotatedKey}` },
    });
    assert.equal(newKeyRes.statusCode, 200);

    // Revoke rotated key
    const revRes = await app.inject({
      method: 'POST',
      url: `/v1/auth/keys/${rotatedRec.id}/revoke`,
    });
    assert.equal(revRes.statusCode, 200);

    const afterRevoke = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${rotatedKey}` },
    });
    assert.equal(afterRevoke.statusCode, 401);
  });

  it('enforces tenant isolation across notifications', async () => {
    const { app, db, rawInject } = await createTestApp();

    // Create notification in Tenant A
    const createA = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: { email: 'tenant-a@example.com' },
      },
    });
    const jobA = createA.json().notification_id as string;

    // Create Tenant B and its API key
    const tenantB = db.createTenantWithKey({ name: 'Tenant B' });

    const listB = await rawInject({
      method: 'GET',
      url: '/v1/notifications',
      headers: { authorization: `Bearer ${tenantB.api_key}` },
    });
    assert.equal(listB.statusCode, 200);
    assert.equal(listB.json().items.length, 0);

    const getAFromB = await rawInject({
      method: 'GET',
      url: `/v1/notifications/${jobA}`,
      headers: { authorization: `Bearer ${tenantB.api_key}` },
    });
    assert.equal(getAFromB.statusCode, 404);
  });

  it('enforces per-tenant rate limiting (429)', async () => {
    const { app } = await createTestApp(10, 3);
    for (let i = 0; i < 3; i++) {
      const ok = await app.inject({ method: 'GET', url: '/v1/policies' });
      assert.equal(ok.statusCode, 200);
    }
    const blocked = await app.inject({ method: 'GET', url: '/v1/policies' });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error.code, 'RATE_LIMITED');
  });

  it('verifies HMAC-SHA256 inbound webhook signatures and rejects invalid ones', async () => {
    const { app, rawInject } = await createTestApp(500);
    const prevSecret = process.env['PINGU_WEBHOOK_SECRET_META_WA'];
    process.env['PINGU_WEBHOOK_SECRET_META_WA'] = 'test_wh_secret';

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/notifications',
        payload: {
          policy_id: 'pol_payment_alert',
          recipient: { phone_whatsapp: '+919876540003', phone_sms: '+919876543210' },
        },
      });
      const { notification_id } = res.json() as { notification_id: string };

      await waitFor(async () => {
        const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
        return d.status === 'AWAITING_ACK';
      });
      const awaiting = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      const waMsgId = awaiting.attempts[0].provider_msg_id as string;

      const payload = { provider_msg_id: waMsgId, status: 'delivered' };

      // Missing signature -> 401
      const missingSig = await rawInject({
        method: 'POST',
        url: '/v1/webhooks/inbound/meta_wa',
        payload,
      });
      assert.equal(missingSig.statusCode, 401);
      assert.equal(missingSig.json().error.code, 'INVALID_WEBHOOK_SIGNATURE');

      // Invalid signature -> 401
      const badSig = await rawInject({
        method: 'POST',
        url: '/v1/webhooks/inbound/meta_wa',
        headers: { 'x-pingu-webhook-signature': 'v1=0000deadbeef' },
        payload,
      });
      assert.equal(badSig.statusCode, 401);

      // Valid HMAC-SHA256 signature -> 200
      const validHmac = crypto
        .createHmac('sha256', 'test_wh_secret')
        .update(JSON.stringify(payload))
        .digest('hex');

      const goodSig = await rawInject({
        method: 'POST',
        url: '/v1/webhooks/inbound/meta_wa',
        headers: {
          'x-pingu-webhook-signature': `v1=${validHmac}`,
          'x-pingu-timestamp': String(Math.floor(Date.now() / 1000)),
        },
        payload,
      });
      assert.equal(goodSig.statusCode, 200);
      assert.equal(goodSig.json().action, 'MARKED_DELIVERED');
    } finally {
      if (prevSecret === undefined) {
        delete process.env['PINGU_WEBHOOK_SECRET_META_WA'];
      } else {
        process.env['PINGU_WEBHOOK_SECRET_META_WA'] = prevSecret;
      }
    }
  });

  it('recovers RETRY_WAIT and expired scheduled jobs across backend restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingu-retry-restart-'));
    const dbPath = path.join(tmpDir, 'pingu.db');

    try {
      const ctx1 = await buildPinguServer({
        dbPath,
        pollIntervalMs: 5000,
        timeScaleMs: 200, // slow retry timer so we can shut down during RETRY_WAIT
        startScheduler: true,
      });
      withAuth(ctx1.app);

      const polRes = await ctx1.app.inject({
        method: 'POST',
        url: '/v1/policies',
        payload: {
          name: 'Retry Recovery Policy',
          priority: 'HIGH',
          respect_quiet_hours: false,
          steps: [
            { channel: 'email', max_retries: 2, base_delay_sec: 2, max_backoff_sec: 5, ack_timeout_sec: 10 },
          ],
        },
      });
      const policyId = polRes.json().id as string;

      // Job 1: enters RETRY_WAIT on attempt #1
      const retryRes = await ctx1.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        payload: {
          policy_id: policyId,
          recipient: { email: 'retry.persist@example.com' },
        },
      });
      const retryJobId = retryRes.json().notification_id as string;

      await waitFor(async () => {
        const d = (await ctx1.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}` })).json();
        return d.status === 'RETRY_WAIT' && Boolean(d.next_retry_at);
      });

      // Job 2: scheduled in the future, with expires_at already near-past
      const expRes = await ctx1.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        payload: {
          policy_id: policyId,
          scheduled_at: new Date(Date.now() + 60_000).toISOString(),
          expires_at: new Date(Date.now() - 1000).toISOString(),
          recipient: { email: 'expired@example.com' },
        },
      });
      const expJobId = expRes.json().notification_id as string;

      await ctx1.app.close();

      // Boot instance 2 with fast timeScaleMs
      const ctx2 = await buildPinguServer({
        dbPath,
        pollIntervalMs: 40,
        timeScaleMs: 5,
        startScheduler: true,
      });
      withAuth(ctx2.app);
      contexts.push(ctx2);

      await waitFor(async () => {
        const r = (await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}` })).json();
        const e = (await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${expJobId}` })).json();
        return r.status === 'DELIVERED' && e.status === 'EXPIRED';
      });

      const recovered = (await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${retryJobId}` })).json();
      assert.equal(recovered.attempts.length, 2);
      assert.ok(recovered.timeline.some((e: { event_type: string }) => e.event_type === 'RECOVERY_RETRY_ARMED'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents concurrent worker double-claims and lease collisions', async () => {
    const { db } = await createTestApp();
    const jobId = 'ntf_concurrent_test';
    const nowIso = new Date().toISOString();

    db.insertJob({
      id: jobId,
      tenant_id: 'ten_default_pingu',
      idempotency_key: null,
      policy_id: 'pol_payment_alert',
      template_id: null,
      recurring_schedule_id: null,
      recipient: { email: 'concurrent@example.com' },
      payload: { variables: {} },
      metadata: {},
      status: 'SCHEDULED',
      current_step_index: 0,
      current_retry: 0,
      delivered_channel: null,
      failure_reason: null,
      last_error: null,
      scheduled_at: nowIso,
      next_retry_at: null,
      ack_deadline_at: null,
      lease_owner: null,
      lease_expires_at: null,
      expires_at: null,
      completed_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    });

    const claim1 = db.claimDueJobs(nowIso);
    const claim2 = db.claimDueJobs(nowIso);
    assert.equal(claim1.length, 1);
    assert.equal(claim2.length, 0);

    // Worker lease exclusivity
    assert.equal(db.claimJobLease(jobId, 'worker_a', 10_000), true);
    assert.equal(db.claimJobLease(jobId, 'worker_b', 10_000), false);
    db.releaseJobLease(jobId, 'worker_a');
    assert.equal(db.claimJobLease(jobId, 'worker_b', 10_000), true);
  });

  it('transitions circuit breaker OPEN -> HALF_OPEN -> CLOSED on recovery', async () => {
    const { db } = await createTestApp();
    const { ProviderCircuitBreaker } = await import('../src/engine/circuitBreaker.ts');
    const cb = new ProviderCircuitBreaker({
      db,
      failureThresholdCount: 2,
      cooldownMs: 50,
    });

    const t0 = 1_000_000;
    cb.recordFailure('prv_aws_ses', true, t0);
    cb.recordFailure('prv_aws_ses', true, t0 + 1);
    assert.equal(cb.isOpen('prv_aws_ses', t0 + 10), true);

    // After cooldown -> HALF_OPEN (allows probe)
    assert.equal(cb.isOpen('prv_aws_ses', t0 + 60), false);
    const halfOpen = cb.getHealthStatuses(db.listProviders(), t0 + 60).find(
      (p) => p.provider_config_id === 'prv_aws_ses'
    );
    assert.equal(halfOpen?.circuit_state, 'HALF_OPEN');

    // Probe succeeds -> CLOSED
    cb.recordSuccess('prv_aws_ses', t0 + 70);
    const closed = cb.getHealthStatuses(db.listProviders(), t0 + 70).find(
      (p) => p.provider_config_id === 'prv_aws_ses'
    );
    assert.equal(closed?.circuit_state, 'CLOSED');
  });

  it('prevents duplicate notifications from concurrent recurring schedule ticks', async () => {
    const { app, db, orchestrator } = await createTestApp();
    const pastDue = new Date(Date.now() - 5000).toISOString();

    db.insertRecurringSchedule({
      id: 'sch_dedupe_test',
      tenant_id: 'ten_default_pingu',
      name: 'Dedupe Cron',
      cron_expression: '* * * * *',
      timezone: 'UTC',
      policy_id: 'pol_payment_alert',
      template_id: null,
      recipient: { phone_whatsapp: '+919876543210' },
      payload: { variables: {} },
      next_run_at: pastDue,
      status: 'ACTIVE',
      created_at: pastDue,
    });

    await Promise.all([orchestrator.tickScheduler(), orchestrator.tickScheduler()]);

    const jobsRes = await app.inject({ method: 'GET', url: '/v1/notifications' });
    const spawned = (jobsRes.json().items as Array<{ recurring_schedule_id: string | null }>).filter(
      (j) => j.recurring_schedule_id === 'sch_dedupe_test'
    );
    assert.equal(spawned.length, 1);
  });

  it('rejects default dev key when NODE_ENV=production', async () => {
    const { rawInject } = await createTestApp();
    const prevEnv = process.env['NODE_ENV'];
    process.env['NODE_ENV'] = 'production';
    try {
      const res = await rawInject({
        method: 'GET',
        url: '/v1/notifications',
        headers: { authorization: 'Bearer pingu_dev_key' },
      });
      assert.equal(res.statusCode, 401);
    } finally {
      if (prevEnv === undefined) {
        delete process.env['NODE_ENV'];
      } else {
        process.env['NODE_ENV'] = prevEnv;
      }
    }
  });

  it('supports policy & template CRUD and enriched analytics summary', async () => {
    const { app } = await createTestApp();

    // Tenant endpoint (redacted secret)
    const tenantRes = await app.inject({ method: 'GET', url: '/v1/tenant' });
    assert.equal(tenantRes.statusCode, 200);
    assert.equal(tenantRes.json().webhook_secret, undefined);

    // Policy create -> patch -> delete
    const polCreate = await app.inject({
      method: 'POST',
      url: '/v1/policies',
      payload: {
        name: 'Temp Policy',
        priority: 'LOW',
        steps: [{ channel: 'email', max_retries: 1, base_delay_sec: 2, max_backoff_sec: 5, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(polCreate.statusCode, 201);
    const polId = polCreate.json().id as string;

    const polPatch = await app.inject({
      method: 'PATCH',
      url: `/v1/policies/${polId}`,
      payload: { name: 'Updated Policy', priority: 'HIGH' },
    });
    assert.equal(polPatch.statusCode, 200);
    assert.equal(polPatch.json().name, 'Updated Policy');

    const polDel = await app.inject({ method: 'DELETE', url: `/v1/policies/${polId}` });
    assert.equal(polDel.statusCode, 200);

    // Template create -> patch -> delete
    const tplCreate = await app.inject({
      method: 'POST',
      url: '/v1/templates',
      payload: {
        slug: 'temp_slug',
        name: 'Temp Template',
        channel_variants: { email: { subject: 'Sub', body: 'Body' } },
      },
    });
    assert.equal(tplCreate.statusCode, 201);
    const tplId = tplCreate.json().id as string;

    const tplPatch = await app.inject({
      method: 'PATCH',
      url: `/v1/templates/${tplId}`,
      payload: { name: 'Renamed Template' },
    });
    assert.equal(tplPatch.statusCode, 200);
    assert.equal(tplPatch.json().name, 'Renamed Template');

    const tplDel = await app.inject({ method: 'DELETE', url: `/v1/templates/${tplId}` });
    assert.equal(tplDel.statusCode, 200);

    // Duplicate template slug returns 409 STATE_CONFLICT (not 500)
    const dupTpl = await app.inject({
      method: 'POST',
      url: '/v1/templates',
      payload: {
        slug: 'payment_alert',
        name: 'Duplicate Slug',
        channel_variants: { email: { subject: 'S', body: 'B' } },
      },
    });
    assert.equal(dupTpl.statusCode, 409);

    // Invalid cron returns 400 INVALID_REQUEST (not 500)
    const badCron = await app.inject({
      method: 'POST',
      url: '/v1/schedules',
      payload: {
        name: 'Bad Cron',
        policy_id: 'pol_payment_alert',
        cron_expression: 'not a cron',
        recipient: { email: 'a@b.com' },
      },
    });
    assert.equal(badCron.statusCode, 400);

    // Enriched analytics summary
    const summaryRes = await app.inject({ method: 'GET', url: '/v1/analytics/summary' });
    assert.equal(summaryRes.statusCode, 200);
    const summary = summaryRes.json();
    assert.ok('avg_delivery_ms' in summary);
    assert.ok('channel_stats' in summary);
    assert.ok('failure_reasons' in summary);
    assert.ok('daily_volume' in summary);
  });

  it('runs Live Fallback Simulator scenarios A-F via real orchestrator and blocks REAL mode injection', async () => {
    const { app } = await createTestApp(5);

    const scenarios: Array<{ id: string; expectedStatus: string; expectedChannel: string | null }> = [
      { id: 'A_EMAIL_SUCCESS', expectedStatus: 'DELIVERED', expectedChannel: 'email' },
      { id: 'B_EMAIL_FAIL_SMS_OK', expectedStatus: 'DELIVERED', expectedChannel: 'sms' },
      { id: 'C_EMAIL_SMS_FAIL_WA_OK', expectedStatus: 'DELIVERED', expectedChannel: 'whatsapp' },
      { id: 'D_ALL_FAIL', expectedStatus: 'FAILED', expectedChannel: null },
      { id: 'E_RETRY_RECOVER', expectedStatus: 'DELIVERED', expectedChannel: 'email' },
      { id: 'F_UNKNOWN_OUTCOME', expectedStatus: 'RECONCILIATION_REQUIRED', expectedChannel: null },
    ];

    for (const sc of scenarios) {
      const runRes = await app.inject({
        method: 'POST',
        url: '/v1/simulator/run',
        payload: { scenario_id: sc.id },
      });
      assert.equal(runRes.statusCode, 202);
      const { notification_id } = runRes.json() as { notification_id: string };

      await waitFor(async () => {
        const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
        return d.status === sc.expectedStatus;
      });

      const detail = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      assert.equal(detail.delivered_channel, sc.expectedChannel);
      assert.equal(detail.metadata.is_simulator, true);
    }

    const runsRes = await app.inject({ method: 'GET', url: '/v1/simulator/runs' });
    assert.equal(runsRes.statusCode, 200);
    assert.equal(runsRes.json().items.length, scenarios.length);

    // Safety guard: block fault injection & simulator when a channel is in REAL mode
    const prevEmailMode = process.env['PINGU_EMAIL_MODE'];
    process.env['PINGU_EMAIL_MODE'] = 'REAL';
    try {
      const simBlocked = await app.inject({
        method: 'POST',
        url: '/v1/providers/prv_aws_ses/simulate',
        payload: { mode: 'PROVIDER_OUTAGE' },
      });
      assert.equal(simBlocked.statusCode, 409);
      assert.equal(simBlocked.json().error.code, 'SIMULATION_BLOCKED_IN_REAL_MODE');

      const runBlocked = await app.inject({
        method: 'POST',
        url: '/v1/simulator/run',
        payload: { scenario_id: 'A_EMAIL_SUCCESS' },
      });
      assert.equal(runBlocked.statusCode, 409);
      assert.equal(runBlocked.json().error.code, 'SIMULATOR_BLOCKED_IN_REAL_MODE');
    } finally {
      if (prevEmailMode === undefined) delete process.env['PINGU_EMAIL_MODE'];
      else process.env['PINGU_EMAIL_MODE'] = prevEmailMode;
    }
  });

  it('exposes /health, /ready, security headers, and creates online SQLite backups', async () => {
    const { app } = await createTestApp();
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.equal(health.headers['x-content-type-options'], 'nosniff');
    assert.equal(health.headers['x-frame-options'], 'DENY');

    const ready = await app.inject({ method: 'GET', url: '/ready' });
    assert.equal(ready.statusCode, 200);
    assert.equal(ready.json().status, 'ready');

    // Verify online VACUUM INTO backup on a file-backed SQLite DB
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pingu-backup-'));
    try {
      const dbPath = path.join(tmpDir, 'pingu.db');
      const backupDir = path.join(tmpDir, 'backups');
      const ctx = await buildPinguServer({ dbPath, startScheduler: false });
      await ctx.app.close();

      // @ts-expect-error scripts/backup.mjs is an untyped ESM helper
      const { runOnlineBackup } = await import('../scripts/backup.mjs');
      const outPath = runOnlineBackup(dbPath, backupDir, 2) as string;
      assert.ok(fs.existsSync(outPath));
      assert.ok(fs.statSync(outPath).size > 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('encrypts per-tenant provider credentials at rest, enforces ADMIN RBAC, and never leaks secrets', async () => {
    const { app, db, rawInject } = await createTestApp();

    // Create a DEVELOPER key to verify RBAC blocks non-ADMINs
    const devKeyRes = await app.inject({
      method: 'POST',
      url: '/v1/auth/keys',
      payload: { name: 'Dev Key', role: 'DEVELOPER' },
    });
    assert.equal(devKeyRes.statusCode, 201);
    const devSecret = devKeyRes.json().api_key as string;
    const tenantId = devKeyRes.json().record.tenant_id as string;

    const forbiddenRes = await rawInject({
      method: 'PUT',
      url: '/v1/providers/email/credentials',
      headers: { authorization: `Bearer ${devSecret}` },
      payload: { credentials: { api_key: 're_super_secret' } },
    });
    assert.equal(forbiddenRes.statusCode, 403);

    // ADMIN stores encrypted credentials
    const putRes = await app.inject({
      method: 'PUT',
      url: '/v1/providers/email/credentials',
      payload: {
        credentials: {
          api_key: 're_super_secret',
          from_email: 'alerts@pingu.test',
        },
      },
    });
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.json().has_tenant_credentials, true);

    // Verify encrypted at rest and never exposed in /v1/providers/health
    const providers = db.listProviders(tenantId);
    const emailCfg = providers.find((p) => p.channel === 'email');
    assert.ok(emailCfg);
    assert.equal(emailCfg.has_tenant_credentials, true);
    const decrypted = db.getDecryptedProviderCredentials(tenantId, 'email');
    assert.deepEqual(decrypted, { api_key: 're_super_secret', from_email: 'alerts@pingu.test' });

    const healthRes = await app.inject({ method: 'GET', url: '/v1/providers/health' });
    assert.equal(healthRes.statusCode, 200);
    const healthStr = JSON.stringify(healthRes.json());
    assert.ok(!healthStr.includes('re_super_secret'));
    const emailHealth = healthRes.json().items.find((p: { channel: string }) => p.channel === 'email');
    assert.equal(emailHealth.has_tenant_credentials, true);
    assert.equal(emailHealth.configured, true);

    // Clear credentials
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/v1/providers/email/credentials',
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(delRes.json().cleared, true);
    assert.equal(db.getDecryptedProviderCredentials(tenantId, 'email'), null);
  });

  it('auto-reconciles RECONCILIATION_REQUIRED jobs via adapter.getStatus()', async () => {
    const { app, db, orchestrator } = await createTestApp();
    await app.inject({
      method: 'POST',
      url: '/v1/providers/prv_aws_ses/simulate',
      payload: { mode: 'UNCERTAIN_TIMEOUT' },
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/notifications',
      payload: {
        policy_id: 'pol_appointment_reminder',
        recipient: { email: 'reconcile@example.com' },
      },
    });
    const { notification_id } = createRes.json() as { notification_id: string };

    await waitFor(async () => {
      const d = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      return d.status === 'RECONCILIATION_REQUIRED';
    });

    const attempt = db.getLatestAwaitingAttempt(notification_id);
    assert.ok(attempt);
    db.updateAttempt(attempt.id, { provider_msg_id: 're_lookup_123', updated_at: new Date().toISOString() });

    const emailAdapter = (await import('../src/adapters/channelAdapters.ts')).CHANNEL_ADAPTERS.email;
    const origGetStatus = emailAdapter.getStatus;
    emailAdapter.getStatus = async () => 'delivered';
    try {
      await orchestrator.reconcilePendingJobs();
      const after = (await app.inject({ method: 'GET', url: `/v1/notifications/${notification_id}` })).json();
      assert.equal(after.status, 'DELIVERED');
      assert.equal(after.delivered_channel, 'email');
    } finally {
      emailAdapter.getStatus = origGetStatus;
    }
  });
});
