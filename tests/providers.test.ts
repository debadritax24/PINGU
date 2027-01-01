import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { afterEach, describe, it } from 'node:test';
import { CHANNEL_ADAPTERS } from '../src/adapters/channelAdapters.ts';
import { validateChannelProviderConfig } from '../src/adapters/providerConfig.ts';
import { ResendEmailAdapter, verifyResendSvixSignature } from '../src/adapters/resendAdapter.ts';
import {
  TwilioSmsAdapter,
  TwilioWhatsAppAdapter,
  verifyTwilioSignature,
} from '../src/adapters/twilioAdapter.ts';
import { MetaWhatsAppAdapter } from '../src/adapters/whatsappAdapter.ts';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';
import { resolveInboundProvider } from '../src/security/webhookAuth.ts';

function mockFetch(
  status: number,
  body: unknown,
  throwErr?: Error
): typeof globalThis.fetch {
  return (async () => {
    if (throwErr) throw throwErr;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
}

describe('Real Provider Adapters (Mocked HTTP)', () => {
  const savedEnv = { ...process.env };

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
  });

  describe('ResendEmailAdapter', () => {
    const baseMsg = {
      channel: 'email' as const,
      to: 'user@example.com',
      subject: 'Hello',
      body: 'Test email body',
    };

    it('returns PROVIDER_MISCONFIGURED when REAL mode lacks credentials (never falls back to MOCK)', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      delete process.env['RESEND_API_KEY'];
      delete process.env['RESEND_FROM_EMAIL'];

      const adapter = new ResendEmailAdapter(CHANNEL_ADAPTERS.email);
      const res = await adapter.send(baseMsg, 'NORMAL', 1);
      assert.equal(res.outcome, 'ERROR');
      if (res.outcome === 'ERROR') {
        assert.equal(res.errorClass, 'AUTHENTICATION_ERROR');
        assert.equal(res.errorCode, 'PROVIDER_MISCONFIGURED');
      }
    });

    it('returns ACCEPTED_ASYNC on successful Resend API 200 response', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_test_123';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const adapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(200, { id: 're_msg_abc123' })
      );
      const res = await adapter.send(baseMsg, 'NORMAL', 1, 'att_idem_1');
      assert.equal(res.outcome, 'ACCEPTED_ASYNC');
      if (res.outcome === 'ACCEPTED_ASYNC') {
        assert.equal(res.providerMsgId, 're_msg_abc123');
      }
    });

    it('classifies 401/403 as AUTHENTICATION_ERROR', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_bad';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const adapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(401, { name: 'validation_error', message: 'API key is invalid' })
      );
      const res = await adapter.send(baseMsg, 'NORMAL', 1);
      assert.equal(res.outcome, 'ERROR');
      if (res.outcome === 'ERROR') {
        assert.equal(res.errorClass, 'AUTHENTICATION_ERROR');
      }
    });

    it('classifies 422 invalid recipient as PERMANENT_RECIPIENT', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_ok';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const adapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(422, { name: 'invalid_to_address', message: 'Invalid recipient email address' })
      );
      const res = await adapter.send(baseMsg, 'NORMAL', 1);
      assert.equal(res.outcome, 'ERROR');
      if (res.outcome === 'ERROR') {
        assert.equal(res.errorClass, 'PERMANENT_RECIPIENT');
      }
    });

    it('classifies 429 as RATE_LIMITED and 500 as TRANSIENT', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_ok';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const rateLimited = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(429, { message: 'Too many requests' })
      );
      const r1 = await rateLimited.send(baseMsg, 'NORMAL', 1);
      assert.equal(r1.outcome, 'ERROR');
      if (r1.outcome === 'ERROR') assert.equal(r1.errorClass, 'RATE_LIMITED');

      const serverErr = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(500, { message: 'Internal error' })
      );
      const r2 = await serverErr.send(baseMsg, 'NORMAL', 1);
      assert.equal(r2.outcome, 'ERROR');
      if (r2.outcome === 'ERROR') assert.equal(r2.errorClass, 'TRANSIENT');
    });

    it('classifies network timeout as UNKNOWN (uncertain outcome)', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_ok';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      const adapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(0, null, timeoutErr)
      );
      const res = await adapter.send(baseMsg, 'NORMAL', 1);
      assert.equal(res.outcome, 'ERROR');
      if (res.outcome === 'ERROR') {
        assert.equal(res.errorClass, 'UNKNOWN');
      }
    });

    it('parses Resend webhook events and verifies Svix HMAC-SHA256 signatures', () => {
      const adapter = new ResendEmailAdapter(CHANNEL_ADAPTERS.email);
      const delivered = adapter.parseWebhook({
        type: 'email.delivered',
        data: { email_id: 're_msg_1' },
      });
      assert.equal(delivered.providerMsgId, 're_msg_1');
      assert.equal(delivered.status, 'delivered');

      const bounced = adapter.parseWebhook({
        type: 'email.bounced',
        data: { email_id: 're_msg_2' },
      });
      assert.equal(bounced.status, 'failed');
      assert.equal(bounced.errorClass, 'PERMANENT_RECIPIENT');

      const rawSecret = Buffer.from('super_secret_svix_key').toString('base64');
      const secret = `whsec_${rawSecret}`;
      const rawBody = JSON.stringify({ type: 'email.delivered', data: { email_id: 're_msg_1' } });
      const svixId = 'msg_123';
      const svixTs = String(Math.floor(Date.now() / 1000));
      const sig = crypto
        .createHmac('sha256', Buffer.from(rawSecret, 'base64'))
        .update(`${svixId}.${svixTs}.${rawBody}`)
        .digest('base64');

      const ok = verifyResendSvixSignature(
        { 'svix-id': svixId, 'svix-timestamp': svixTs, 'svix-signature': `v1,${sig}` },
        rawBody,
        secret
      );
      assert.equal(ok.ok, true);

      const bad = verifyResendSvixSignature(
        { 'svix-id': svixId, 'svix-timestamp': svixTs, 'svix-signature': 'v1,bad==' },
        rawBody,
        secret
      );
      assert.equal(bad.ok, false);
    });
  });

  describe('TwilioSmsAdapter', () => {
    const baseSms = {
      channel: 'sms' as const,
      to: '+15551234567',
      body: 'PINGU SMS test',
    };

    it('returns ACCEPTED_ASYNC with Twilio SID on 201 response', async () => {
      process.env['PINGU_SMS_MODE'] = 'REAL';
      process.env['TWILIO_ACCOUNT_SID'] = 'AC123';
      process.env['TWILIO_AUTH_TOKEN'] = 'auth_tok';
      process.env['TWILIO_FROM_NUMBER'] = '+15550000000';

      const adapter = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(201, { sid: 'SM_twilio_999', status: 'queued' })
      );
      const res = await adapter.send(baseSms, 'NORMAL', 1);
      assert.equal(res.outcome, 'ACCEPTED_ASYNC');
      if (res.outcome === 'ACCEPTED_ASYNC') {
        assert.equal(res.providerMsgId, 'SM_twilio_999');
      }
    });

    it('classifies 401 invalid credentials and 21211 invalid phone number', async () => {
      process.env['PINGU_SMS_MODE'] = 'REAL';
      process.env['TWILIO_ACCOUNT_SID'] = 'AC123';
      process.env['TWILIO_AUTH_TOKEN'] = 'bad_tok';
      process.env['TWILIO_FROM_NUMBER'] = '+15550000000';

      const authErr = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(401, { code: 20003, message: 'Authenticate' })
      );
      const r1 = await authErr.send(baseSms, 'NORMAL', 1);
      assert.equal(r1.outcome, 'ERROR');
      if (r1.outcome === 'ERROR') assert.equal(r1.errorClass, 'AUTHENTICATION_ERROR');

      const badNum = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(400, { code: 21211, message: "The 'To' number is not a valid phone number." })
      );
      const r2 = await badNum.send(baseSms, 'NORMAL', 1);
      assert.equal(r2.outcome, 'ERROR');
      if (r2.outcome === 'ERROR') assert.equal(r2.errorClass, 'PERMANENT_RECIPIENT');

      const srvErr = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(503, { message: 'Service Unavailable' })
      );
      const r3 = await srvErr.send(baseSms, 'NORMAL', 1);
      assert.equal(r3.outcome, 'ERROR');
      if (r3.outcome === 'ERROR') assert.equal(r3.errorClass, 'TRANSIENT');
    });

    it('parses Twilio form delivery callbacks and verifies X-Twilio-Signature', () => {
      const adapter = new TwilioSmsAdapter(CHANNEL_ADAPTERS.sms);
      const delivered = adapter.parseWebhook({
        MessageSid: 'SM_twilio_1',
        MessageStatus: 'delivered',
      });
      assert.equal(delivered.providerMsgId, 'SM_twilio_1');
      assert.equal(delivered.status, 'delivered');

      const undelivered = adapter.parseWebhook({
        MessageSid: 'SM_twilio_2',
        MessageStatus: 'undelivered',
        ErrorCode: '30006',
        ErrorMessage: 'Landline or unreachable carrier',
      });
      assert.equal(undelivered.status, 'failed');
      assert.equal(undelivered.errorClass, 'PERMANENT_RECIPIENT');

      const url = 'https://pingu.example/v1/webhooks/inbound/twilio';
      const params = { MessageSid: 'SM_twilio_1', MessageStatus: 'delivered' };
      const authToken = 'twilio_test_secret';
      const data = url + 'MessageSidSM_twilio_1MessageStatusdelivered';
      const sig = crypto.createHmac('sha1', authToken).update(data).digest('base64');

      assert.equal(verifyTwilioSignature(url, params, authToken, sig).ok, true);
      assert.equal(verifyTwilioSignature(url, params, authToken, 'bad_sig').ok, false);
    });
  });

  describe('MetaWhatsAppAdapter', () => {
    const baseWa = {
      channel: 'whatsapp' as const,
      to: '+919876543210',
      body: 'Fallback body',
      providerTemplateId: 'wa_payment_alert_v1',
      templateParams: ['Alex', 'INR 500'],
      language: 'en_US',
    };

    it('returns ACCEPTED_ASYNC with wamid on successful template submission', async () => {
      process.env['PINGU_WHATSAPP_MODE'] = 'REAL';
      process.env['META_WA_ACCESS_TOKEN'] = 'eaag_test';
      process.env['META_WA_PHONE_NUMBER_ID'] = '123456';

      const adapter = new MetaWhatsAppAdapter(
        CHANNEL_ADAPTERS.whatsapp,
        mockFetch(200, { messages: [{ id: 'wamid.HBgM123' }] })
      );
      const res = await adapter.send(baseWa, 'NORMAL', 1);
      assert.equal(res.outcome, 'ACCEPTED_ASYNC');
      if (res.outcome === 'ACCEPTED_ASYNC') {
        assert.equal(res.providerMsgId, 'wamid.HBgM123');
      }
    });

    it('classifies invalid template (132001), invalid recipient (131026), and permission failure (190)', async () => {
      process.env['PINGU_WHATSAPP_MODE'] = 'REAL';
      process.env['META_WA_ACCESS_TOKEN'] = 'eaag_test';
      process.env['META_WA_PHONE_NUMBER_ID'] = '123456';

      const tplErr = new MetaWhatsAppAdapter(
        CHANNEL_ADAPTERS.whatsapp,
        mockFetch(400, { error: { code: 132001, message: 'Template name does not exist' } })
      );
      const r1 = await tplErr.send(baseWa, 'NORMAL', 1);
      assert.equal(r1.outcome, 'ERROR');
      if (r1.outcome === 'ERROR') assert.equal(r1.errorClass, 'PERMANENT_CONTENT');

      const recErr = new MetaWhatsAppAdapter(
        CHANNEL_ADAPTERS.whatsapp,
        mockFetch(400, { error: { code: 131026, message: 'Message undeliverable' } })
      );
      const r2 = await recErr.send(baseWa, 'NORMAL', 1);
      assert.equal(r2.outcome, 'ERROR');
      if (r2.outcome === 'ERROR') assert.equal(r2.errorClass, 'PERMANENT_RECIPIENT');

      const permErr = new MetaWhatsAppAdapter(
        CHANNEL_ADAPTERS.whatsapp,
        mockFetch(401, { error: { code: 190, message: 'Invalid OAuth access token' } })
      );
      const r3 = await permErr.send(baseWa, 'NORMAL', 1);
      assert.equal(r3.outcome, 'ERROR');
      if (r3.outcome === 'ERROR') assert.equal(r3.errorClass, 'AUTHENTICATION_ERROR');
    });

    it('parses Meta WhatsApp Cloud API delivery and failure status webhooks', () => {
      const adapter = new MetaWhatsAppAdapter(CHANNEL_ADAPTERS.whatsapp);
      const delivered = adapter.parseWebhook({
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [{ id: 'wamid.1', status: 'delivered' }],
                },
              },
            ],
          },
        ],
      });
      assert.equal(delivered.providerMsgId, 'wamid.1');
      assert.equal(delivered.status, 'delivered');

      const failed = adapter.parseWebhook({
        entry: [
          {
            changes: [
              {
                value: {
                  statuses: [
                    {
                      id: 'wamid.2',
                      status: 'failed',
                      errors: [{ code: 131026, title: 'Message undeliverable' }],
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      assert.equal(failed.status, 'failed');
      assert.equal(failed.errorClass, 'PERMANENT_RECIPIENT');
    });
  });

  describe('Provider Modes & End-to-End Fallback Integration', () => {
    const contexts: PinguAppContext[] = [];

    afterEach(async () => {
      while (contexts.length > 0) {
        await contexts.pop()!.app.close();
      }
    });

    it('executes Email -> SMS -> WhatsApp fallback and handles out-of-order webhooks + DISABLED mode', async () => {
      const ctx = await buildPinguServer({
        dbPath: ':memory:',
        pollIntervalMs: 50,
        timeScaleMs: 10,
        startScheduler: true,
      });
      contexts.push(ctx);
      const auth = { authorization: 'Bearer pingu_dev_key' };

      // Create policy: Email -> SMS -> WhatsApp (no quiet hours)
      const pol = await ctx.app.inject({
        method: 'POST',
        url: '/v1/policies',
        headers: auth,
        payload: {
          name: 'E2E Email -> SMS -> WA',
          priority: 'HIGH',
          respect_quiet_hours: false,
          steps: [
            { channel: 'email', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 5 },
            { channel: 'sms', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 5 },
            { channel: 'whatsapp', max_retries: 0, base_delay_sec: 1, max_backoff_sec: 2, ack_timeout_sec: 5 },
          ],
        },
      });
      const policyId = pol.json().id as string;

      // Email bounces (0002), SMS bounces (0002), WhatsApp delivers
      const createRes = await ctx.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: auth,
        payload: {
          policy_id: policyId,
          recipient: {
            email: 'bounce@example.com',
            phone_sms: '+919876540002',
            phone_whatsapp: '+919876543210',
          },
        },
      });
      const jobId = createRes.json().notification_id as string;

      // Wait for delivery via WhatsApp
      let deliveredDetail: { delivered_channel: string; attempts: Array<{ channel: string }> } | null = null;
      for (let i = 0; i < 60; i++) {
        const d = (await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${jobId}`, headers: auth })).json();
        if (d.status === 'DELIVERED') {
          deliveredDetail = d;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(deliveredDetail, 'Timed out waiting for WhatsApp fallback delivery');
      assert.equal(deliveredDetail.delivered_channel, 'whatsapp');
      assert.equal(deliveredDetail.attempts.length, 3);
      assert.equal(deliveredDetail.attempts[0]?.channel, 'email');
      assert.equal(deliveredDetail.attempts[1]?.channel, 'sms');
      assert.equal(deliveredDetail.attempts[2]?.channel, 'whatsapp');

      // Test DISABLED provider mode fails cleanly when all providers are disabled
      process.env['PINGU_EMAIL_MODE'] = 'DISABLED';
      process.env['PINGU_SMS_MODE'] = 'DISABLED';
      process.env['PINGU_WHATSAPP_MODE'] = 'DISABLED';

      const health = (await ctx.app.inject({ method: 'GET', url: '/v1/providers/health', headers: auth })).json();
      assert.ok(health.items.every((p: { provider_mode: string }) => p.provider_mode === 'DISABLED'));

      const disabledRes = await ctx.app.inject({
        method: 'POST',
        url: '/v1/notifications',
        headers: auth,
        payload: {
          policy_id: policyId,
          recipient: {
            email: 'ok@example.com',
            phone_sms: '+919876543210',
            phone_whatsapp: '+919876543210',
          },
        },
      });
      const disabledId = disabledRes.json().notification_id as string;

      let failedDetail: { failure_reason: string; attempts: Array<{ error_code: string }> } | null = null;
      for (let i = 0; i < 60; i++) {
        const d = (await ctx.app.inject({ method: 'GET', url: `/v1/notifications/${disabledId}`, headers: auth })).json();
        if (d.status === 'FAILED') {
          failedDetail = d;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(failedDetail, 'Timed out waiting for FAILED status in DISABLED mode');
      assert.equal(failedDetail.failure_reason, 'ALL_CHANNELS_EXHAUSTED');
      assert.ok(failedDetail.attempts.every((a) => a.error_code === 'PROVIDER_DISABLED'));
    });
  });

  describe('Provider getStatus() lookup', () => {
    it('maps Resend GET /emails/:id last_event to delivered / failed / pending', async () => {
      process.env['PINGU_EMAIL_MODE'] = 'REAL';
      process.env['RESEND_API_KEY'] = 're_test_123';
      process.env['RESEND_FROM_EMAIL'] = 'noreply@pingu.test';

      const deliveredAdapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(200, { id: 're_1', last_event: 'delivered' })
      );
      assert.equal(await deliveredAdapter.getStatus('re_1'), 'delivered');

      const bouncedAdapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(200, { id: 're_2', last_event: 'bounced' })
      );
      assert.equal(await bouncedAdapter.getStatus('re_2'), 'failed');

      const sentAdapter = new ResendEmailAdapter(
        CHANNEL_ADAPTERS.email,
        mockFetch(200, { id: 're_3', last_event: 'sent' })
      );
      assert.equal(await sentAdapter.getStatus('re_3'), 'pending');
    });

    it('maps Twilio GET Messages/:sid.json status to delivered / failed / pending', async () => {
      process.env['PINGU_SMS_MODE'] = 'REAL';
      process.env['TWILIO_ACCOUNT_SID'] = 'AC_test';
      process.env['TWILIO_AUTH_TOKEN'] = 'tok_test';
      process.env['TWILIO_FROM_NUMBER'] = '+15550001111';

      const deliveredSms = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(200, { sid: 'SM_1', status: 'delivered' })
      );
      assert.equal(await deliveredSms.getStatus('SM_1'), 'delivered');

      const failedSms = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(200, { sid: 'SM_2', status: 'undelivered' })
      );
      assert.equal(await failedSms.getStatus('SM_2'), 'failed');

      const queuedSms = new TwilioSmsAdapter(
        CHANNEL_ADAPTERS.sms,
        mockFetch(200, { sid: 'SM_3', status: 'queued' })
      );
      assert.equal(await queuedSms.getStatus('SM_3'), 'pending');
    });
  });

  describe('TwilioWhatsAppAdapter', () => {
    it('validates config and routes whatsapp webhooks to twilio_wa when PINGU_WHATSAPP_PROVIDER=twilio', () => {
      process.env['PINGU_WHATSAPP_PROVIDER'] = 'twilio';
      process.env['PINGU_WHATSAPP_MODE'] = 'REAL';
      delete process.env['TWILIO_WHATSAPP_FROM'];
      process.env['TWILIO_ACCOUNT_SID'] = 'AC_wa_test';
      process.env['TWILIO_AUTH_TOKEN'] = 'tok_wa_test';

      const missingFrom = validateChannelProviderConfig('whatsapp');
      assert.equal(missingFrom.valid, false);
      assert.equal(missingFrom.reason, 'Missing TWILIO_WHATSAPP_FROM');

      process.env['TWILIO_WHATSAPP_FROM'] = '+14155238886';
      assert.equal(validateChannelProviderConfig('whatsapp').valid, true);
      assert.deepEqual(resolveInboundProvider('whatsapp'), {
        canonical: 'twilio_wa',
        channel: 'whatsapp',
      });
      assert.deepEqual(resolveInboundProvider('twilio_wa'), {
        canonical: 'twilio_wa',
        channel: 'whatsapp',
      });
    });

    it('sends whatsapp:-prefixed Twilio form payload and supports status lookup + webhook parsing', async () => {
      process.env['PINGU_WHATSAPP_PROVIDER'] = 'twilio';
      process.env['PINGU_WHATSAPP_MODE'] = 'REAL';
      process.env['TWILIO_ACCOUNT_SID'] = 'AC_wa_test';
      process.env['TWILIO_AUTH_TOKEN'] = 'tok_wa_test';
      process.env['TWILIO_WHATSAPP_FROM'] = '+14155238886';
      process.env['PINGU_PUBLIC_URL'] = 'https://notify.example.com';

      let capturedBody = '';
      const adapter = new TwilioWhatsAppAdapter(CHANNEL_ADAPTERS.whatsapp, (async (_url, init) => {
        capturedBody = String(init?.body ?? '');
        return new Response(JSON.stringify({ sid: 'SM_wa_123' }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof globalThis.fetch);

      const res = await adapter.send(
        { channel: 'whatsapp', to: '+919876543210', body: 'Hello via Twilio WA' },
        'NORMAL',
        1
      );
      assert.equal(res.outcome, 'ACCEPTED_ASYNC');
      if (res.outcome === 'ACCEPTED_ASYNC') {
        assert.equal(res.providerMsgId, 'SM_wa_123');
      }
      const params = new URLSearchParams(capturedBody);
      assert.equal(params.get('To'), 'whatsapp:+919876543210');
      assert.equal(params.get('From'), 'whatsapp:+14155238886');
      assert.equal(
        params.get('StatusCallback'),
        'https://notify.example.com/v1/webhooks/inbound/twilio_wa'
      );

      assert.deepEqual(
        adapter.parseWebhook({ MessageSid: 'SM_wa_123', MessageStatus: 'read' }),
        { providerMsgId: 'SM_wa_123', status: 'delivered' }
      );

      const statusAdapter = new TwilioWhatsAppAdapter(
        CHANNEL_ADAPTERS.whatsapp,
        mockFetch(200, { sid: 'SM_wa_123', status: 'read' })
      );
      assert.equal(await statusAdapter.getStatus('SM_wa_123'), 'delivered');
    });

    it('returns PROVIDER_MISCONFIGURED in REAL mode without credentials', async () => {
      process.env['PINGU_WHATSAPP_PROVIDER'] = 'twilio';
      process.env['PINGU_WHATSAPP_MODE'] = 'REAL';
      delete process.env['TWILIO_ACCOUNT_SID'];
      delete process.env['TWILIO_AUTH_TOKEN'];
      delete process.env['TWILIO_WHATSAPP_FROM'];

      const adapter = new TwilioWhatsAppAdapter(CHANNEL_ADAPTERS.whatsapp);
      const res = await adapter.send(
        { channel: 'whatsapp', to: '+919876543210', body: 'Hello' },
        'NORMAL',
        1
      );
      assert.equal(res.outcome, 'ERROR');
      if (res.outcome === 'ERROR') {
        assert.equal(res.errorCode, 'PROVIDER_MISCONFIGURED');
      }
    });
  });
});
