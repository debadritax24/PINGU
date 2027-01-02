import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { validateOutboundWebhookUrl } from '../src/security/ssrf.ts';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';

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

describe('Security Hardening Regression Tests', () => {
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

  it('blocks arbitrary :provider bypass and enforces provider-to-attempt channel binding', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', pollIntervalMs: 50, timeScaleMs: 500 });
    contexts.push(ctx);

    // 1. Unknown :provider must be rejected immediately
    const customRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/custom',
      payload: { provider_msg_id: 'wa_123', status: 'delivered' },
    });
    assert.equal(customRes.statusCode, 400);
    assert.equal(customRes.json().error.code, 'INVALID_REQUEST');

    // 2. Create an async WhatsApp job in AWAITING_ACK
    const createRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: { phone_whatsapp: '+919876540003', phone_sms: '+919876543210' },
      },
    });
    assert.equal(createRes.statusCode, 202);
    const jobId = createRes.json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'AWAITING_ACK';
    });

    const detail = (
      await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
    ).json();
    const waMsgId = detail.attempts[0].provider_msg_id as string;

    // 3. Posting a WhatsApp provider_msg_id to /twilio must be rejected as PROVIDER_MISMATCH
    const mismatchRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/twilio',
      payload: { provider_msg_id: waMsgId, status: 'delivered' },
    });
    assert.equal(mismatchRes.statusCode, 400);
    assert.equal(mismatchRes.json().error.code, 'PROVIDER_MISMATCH');

    const afterMismatch = (
      await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: DEV_AUTH })
    ).json();
    assert.equal(afterMismatch.status, 'AWAITING_ACK');
  });

  it('removes pingu_whsec_demo fallback and fails closed in REAL mode and production', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    const payload = { provider_msg_id: 'wa_demo_forge', status: 'delivered' };
    const rawBody = JSON.stringify(payload);
    const demoSig = crypto.createHmac('sha256', 'pingu_whsec_demo').update(rawBody).digest('hex');

    // Forged signature with old hardcoded 'pingu_whsec_demo' must fail even with no env secret
    const forgedDemo = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      headers: { 'x-pingu-webhook-signature': `v1=${demoSig}` },
      payload,
    });
    assert.equal(forgedDemo.statusCode, 401);

    // Resend secret cannot be bypassed via x-pingu-webhook-signature
    process.env['RESEND_WEBHOOK_SECRET'] = `whsec_${Buffer.from('resend_test_key').toString('base64')}`;
    const bypassResend = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/resend',
      headers: { 'x-pingu-webhook-signature': `v1=${demoSig}` },
      payload: { type: 'email.delivered', data: { email_id: 're_1' } },
    });
    assert.equal(bypassResend.statusCode, 401);

    // Twilio token cannot be bypassed via x-pingu-webhook-signature or svix-signature
    process.env['TWILIO_AUTH_TOKEN'] = 'twilio_real_token';
    const bypassTwilio = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/twilio',
      headers: { 'x-pingu-webhook-signature': `v1=${demoSig}` },
      payload: { MessageSid: 'SM_1', MessageStatus: 'delivered' },
    });
    assert.equal(bypassTwilio.statusCode, 401);

    // Meta app secret requires X-Hub-Signature-256 and rejects X-PINGU-Webhook-Signature bypass
    process.env['META_WA_APP_SECRET'] = 'meta_real_secret';
    const bypassMeta = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      headers: { 'x-pingu-webhook-signature': `v1=${demoSig}` },
      payload,
    });
    assert.equal(bypassMeta.statusCode, 401);

    const validMetaSig = crypto
      .createHmac('sha256', 'meta_real_secret')
      .update(rawBody)
      .digest('hex');
    const validMeta = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      headers: { 'x-hub-signature-256': `sha256=${validMetaSig}` },
      payload,
    });
    assert.equal(validMeta.statusCode, 200);

    // Fail closed in REAL mode when provider webhook secret is unset
    delete process.env['RESEND_WEBHOOK_SECRET'];
    delete process.env['TWILIO_AUTH_TOKEN'];
    delete process.env['META_WA_APP_SECRET'];
    process.env['PINGU_EMAIL_MODE'] = 'REAL';
    process.env['PINGU_SMS_MODE'] = 'REAL';
    process.env['PINGU_WHATSAPP_MODE'] = 'REAL';

    for (const prov of ['resend', 'twilio', 'meta_wa']) {
      const res = await ctx.app.inject({
        method: 'POST',
        url: `/v1/webhooks/inbound/${prov}`,
        payload: { provider_msg_id: 'msg_1', status: 'delivered' },
      });
      assert.equal(res.statusCode, 401, `Expected ${prov} to fail closed in REAL mode`);
    }

    // Fail closed in NODE_ENV=production even in MOCK mode
    process.env['PINGU_EMAIL_MODE'] = 'MOCK';
    process.env['PINGU_SMS_MODE'] = 'MOCK';
    process.env['PINGU_WHATSAPP_MODE'] = 'MOCK';
    process.env['NODE_ENV'] = 'production';
    const prodUnsigned = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      payload,
    });
    assert.equal(prodUnsigned.statusCode, 401);
  });

  it('requires non-empty META_WA_VERIFY_TOKEN and meta_wa provider on GET webhook challenge', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    delete process.env['META_WA_VERIFY_TOKEN'];
    const noEnv = await ctx.app.inject({
      method: 'GET',
      url: '/v1/webhooks/inbound/meta_wa?hub.mode=subscribe&hub.verify_token=anything&hub.challenge=ch_123',
    });
    assert.equal(noEnv.statusCode, 403);

    process.env['META_WA_VERIFY_TOKEN'] = 'secret_verify_tok';
    const wrongProv = await ctx.app.inject({
      method: 'GET',
      url: '/v1/webhooks/inbound/twilio?hub.mode=subscribe&hub.verify_token=secret_verify_tok&hub.challenge=ch_123',
    });
    assert.equal(wrongProv.statusCode, 403);

    const wrongTok = await ctx.app.inject({
      method: 'GET',
      url: '/v1/webhooks/inbound/meta_wa?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=ch_123',
    });
    assert.equal(wrongTok.statusCode, 403);

    const ok = await ctx.app.inject({
      method: 'GET',
      url: '/v1/webhooks/inbound/meta_wa?hub.mode=subscribe&hub.verify_token=secret_verify_tok&hub.challenge=ch_123',
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.body, 'ch_123');
  });

  it('blocks SSRF targets on PUT /v1/tenant/webhook and DNS-resolved private IPs', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/hook',
      'http://localhost:3000/hook',
      'http://10.0.0.1/hook',
      'http://172.16.0.1/hook',
      'http://192.168.1.1/hook',
      'http://[::1]/hook',
      'http://[::ffff:127.0.0.1]/hook',
      'http://2130706433/hook',
      'http://metadata.google.internal/computeMetadata/v1/',
      'ftp://example.com/hook',
    ];

    for (const url of blockedUrls) {
      const res = await ctx.app.inject({
        method: 'PUT',
        url: '/v1/tenant/webhook',
        headers: DEV_AUTH,
        payload: { webhook_url: url },
      });
      assert.equal(res.statusCode, 400, `Expected SSRF URL to be rejected: ${url}`);
    }

    const dnsBlocked = await validateOutboundWebhookUrl('https://rebind.example.com/hook', {
      resolveDns: true,
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    });
    assert.equal(dnsBlocked.ok, false);

    const dnsFailClosed = await validateOutboundWebhookUrl('https://unresolvable.example.com/hook', {
      resolveDns: true,
      failClosedOnDnsError: true,
      lookupFn: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.equal(dnsFailClosed.ok, false);

    const dnsDevFallback = await validateOutboundWebhookUrl('https://offline-dev.example.com/hook', {
      resolveDns: true,
      failClosedOnDnsError: false,
      lookupFn: async () => {
        throw new Error('ENOTFOUND');
      },
    });
    assert.equal(dnsDevFallback.ok, true);

    const validRes = await ctx.app.inject({
      method: 'PUT',
      url: '/v1/tenant/webhook',
      headers: DEV_AUTH,
      payload: { webhook_url: 'https://hooks.example.com/pingu' },
    });
    assert.equal(validRes.statusCode, 200);
    assert.equal(validRes.json().webhook_url, 'https://hooks.example.com/pingu');
  });

  it('dispatches outbound webhooks outside job locks, signs t.<rawBody>, and aborts slow hooks on shutdown', async () => {
    const captured: Array<{ url: string; headers: Record<string, string>; body: string; redirect?: string; hasSignal: boolean }> = [];

    const ctx1 = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs: 5,
      outboundWebhookTimeoutMs: 500,
      outboundFetch: (async (url, init) => {
        captured.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ''),
          redirect: init?.redirect,
          hasSignal: Boolean(init?.signal),
        });
        return new Response('ok', { status: 200 });
      }) as typeof globalThis.fetch,
    });
    contexts.push(ctx1);

    await ctx1.app.inject({
      method: 'PUT',
      url: '/v1/tenant/webhook',
      headers: DEV_AUTH,
      payload: { webhook_url: 'https://hooks.example.com/events' },
    });

    const tenant = ctx1.db.getTenant();
    assert.ok(tenant?.webhook_secret);
    assert.notEqual(tenant.webhook_secret, 'pingu_whsec_demo');

    const createRes = await ctx1.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: { phone_whatsapp: '+919876543210' },
      },
    });
    assert.equal(createRes.statusCode, 202);

    await waitFor(() => captured.length >= 1);
    const req = captured[0]!;
    assert.equal(req.url, 'https://hooks.example.com/events');
    assert.equal(req.redirect, 'error');
    assert.equal(req.hasSignal, true);

    const parsedBody = JSON.parse(req.body) as Record<string, unknown>;
    assert.equal(parsedBody['event_type'], 'notification.delivered');
    assert.equal('signature' in parsedBody, false);

    const sigHeader = req.headers['X-PINGU-Signature'] ?? '';
    const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sigHeader);
    assert.ok(match, `Unexpected signature header: ${sigHeader}`);
    const expectedHmac = crypto
      .createHmac('sha256', tenant.webhook_secret)
      .update(`${match[1]}.${req.body}`)
      .digest('hex');
    assert.equal(match[2], expectedHmac);

    // Slow/hanging webhook must NOT block job lock or app.close() shutdown
    let fetchStarted = false;
    let abortedOnShutdown = false;
    const ctx2 = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs: 5,
      outboundWebhookTimeoutMs: 30_000,
      outboundFetch: ((_url, init) =>
        new Promise((_resolve, reject) => {
          fetchStarted = true;
          init?.signal?.addEventListener('abort', () => {
            abortedOnShutdown = true;
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        })) as typeof globalThis.fetch,
    });

    await ctx2.app.inject({
      method: 'PUT',
      url: '/v1/tenant/webhook',
      headers: DEV_AUTH,
      payload: { webhook_url: 'https://hooks.example.com/hanging' },
    });

    const slowRes = await ctx2.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: { phone_whatsapp: '+919876543210' },
      },
    });
    const slowJobId = slowRes.json().notification_id as string;

    await waitFor(async () => {
      const d = (
        await ctx2.app.inject({ method: 'GET', url: `/v1/notifications/${slowJobId}`, headers: DEV_AUTH })
      ).json();
      return d.status === 'DELIVERED';
    });
    // Ensure the outbound webhook request is actually in flight (past DNS validation) before closing
    await waitFor(() => fetchStarted);

    const closeStart = Date.now();
    await ctx2.app.close();
    assert.ok(Date.now() - closeStart < 1000, 'Shutdown should not block on hanging outbound webhooks');
    assert.equal(abortedOnShutdown, true);
  });

  it('enforces cross-tenant isolation on template_id, policy_id, provider_config_id and provisions tenant providers', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    const tenantB = ctx.db.createTenantWithKey({ name: 'Tenant B' });
    const authB = { authorization: `Bearer ${tenantB.api_key}` };

    // Tenant B has seeded provider_configs and can create policies & add providers
    const listProvB = await ctx.app.inject({ method: 'GET', url: '/v1/providers', headers: authB });
    assert.equal(listProvB.statusCode, 200);
    assert.equal(listProvB.json().items.length, 3);

    const addProvB = await ctx.app.inject({
      method: 'POST',
      url: '/v1/providers',
      headers: authB,
      payload: { channel: 'email', provider_name: 'resend' },
    });
    assert.equal(addProvB.statusCode, 201);

    const polBRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: authB,
      payload: {
        name: 'Tenant B Policy',
        steps: [{ channel: 'email', max_retries: 1, base_delay_sec: 1, max_backoff_sec: 5, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(polBRes.statusCode, 201);
    const polBId = polBRes.json().id as string;

    // Tenant B cannot reference Tenant A's provider_config_id in createPolicy or updatePolicy
    const crossProvCreate = await ctx.app.inject({
      method: 'POST',
      url: '/v1/policies',
      headers: authB,
      payload: {
        name: 'IDOR Policy',
        steps: [{ channel: 'email', provider_config_id: 'prv_aws_ses' }],
      },
    });
    assert.equal(crossProvCreate.statusCode, 404);

    const crossProvPatch = await ctx.app.inject({
      method: 'PATCH',
      url: `/v1/policies/${polBId}`,
      headers: authB,
      payload: {
        steps: [{ channel: 'email', provider_config_id: 'prv_aws_ses', max_retries: 1, base_delay_sec: 1, max_backoff_sec: 5, ack_timeout_sec: 10 }],
      },
    });
    assert.equal(crossProvPatch.statusCode, 404);

    // Tenant B cannot use Tenant A's template_id in POST /v1/notifications
    const crossTplNotif = await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: authB,
      payload: {
        policy_id: polBId,
        template_id: 'tpl_payment_alert',
        recipient: { email: 'b@example.com' },
      },
    });
    assert.equal(crossTplNotif.statusCode, 404);

    // Direct orchestrator call also enforces tenant_id on template_id and policy_id
    await assert.rejects(
      () =>
        ctx.orchestrator.scheduleNotification({
          tenant_id: tenantB.tenant_id,
          policy_id: polBId,
          template_id: 'tpl_payment_alert',
          recipient: { email: 'b@example.com' },
        }),
      (err: Error & { statusCode?: number }) => err.statusCode === 404
    );

    // Tenant B cannot reference Tenant A's policy_id or template_id in POST /v1/schedules
    const crossSchedPol = await ctx.app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: authB,
      payload: {
        policy_id: 'pol_payment_alert',
        cron_expression: '0 9 * * *',
        recipient: { email: 'b@example.com' },
      },
    });
    assert.equal(crossSchedPol.statusCode, 404);

    const crossSchedTpl = await ctx.app.inject({
      method: 'POST',
      url: '/v1/schedules',
      headers: authB,
      payload: {
        policy_id: polBId,
        template_id: 'tpl_payment_alert',
        cron_expression: '0 9 * * *',
        recipient: { email: 'b@example.com' },
      },
    });
    assert.equal(crossSchedTpl.statusCode, 404);
  });

  it('restricts CORS origins, validates API key expires_at, and bounds webhook preParsing memory', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    // CORS must not reflect arbitrary origin
    const evilCors = await ctx.app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://evil.example.com' },
    });
    assert.equal(evilCors.headers['access-control-allow-origin'], undefined);

    // Invalid expires_at must be rejected with 400 (not stored as unexpirable NaN date)
    const badExpiry = await ctx.app.inject({
      method: 'POST',
      url: '/v1/auth/keys',
      headers: DEV_AUTH,
      payload: { name: 'Bad Expiry Key', role: 'VIEWER', expires_at: 'not-a-date' },
    });
    assert.equal(badExpiry.statusCode, 400);
    assert.equal(badExpiry.json().error.code, 'INVALID_REQUEST');

    // Defense-in-depth: DB verifyApiKey rejects unparseable expires_at
    const validKey = ctx.db.createApiKey({
      tenant_id: 'ten_default_pingu',
      name: 'Corrupt Expiry Test',
      role: 'VIEWER',
    });
    ctx.db.db
      .prepare('UPDATE api_keys SET expires_at = ? WHERE id = ?')
      .run('not-a-date', validKey.record.id);
    assert.equal(ctx.db.verifyApiKey(validKey.api_key), null);

    // Oversized webhook body (>256 KB) must return 413 during preParsing
    const oversized = JSON.stringify({
      provider_msg_id: 'wa_big',
      status: 'delivered',
      padding: 'a'.repeat(300 * 1024),
    });
    const bigRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/webhooks/inbound/meta_wa',
      headers: { 'content-type': 'application/json' },
      payload: oversized,
    });
    assert.equal(bigRes.statusCode, 413);
  });
});
