import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { buildPinguServer, type PinguAppContext } from '../src/api/server.ts';
import { assertProductionEncryptionKey, encryptSecretJson } from '../src/security/cryptoVault.ts';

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

describe('Section 1 Launch Readiness Tests', () => {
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

  it('fails closed in production when PINGU_ENCRYPTION_KEY is missing or weak', () => {
    process.env['NODE_ENV'] = 'production';
    delete process.env['PINGU_ENCRYPTION_KEY'];
    assert.throws(() => assertProductionEncryptionKey());
    assert.throws(() => encryptSecretJson({ api_key: 're_123' }));

    process.env['PINGU_ENCRYPTION_KEY'] = 'short';
    assert.throws(() => assertProductionEncryptionKey());

    process.env['PINGU_ENCRYPTION_KEY'] = 'a-strong-production-secret-key-32bytes';
    assert.equal(
      assertProductionEncryptionKey(),
      'a-strong-production-secret-key-32bytes'
    );
  });

  it('supports bootstrap tenant provisioning via PINGU_BOOTSTRAP_TOKEN and rejects invalid tokens', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    // Disabled when PINGU_BOOTSTRAP_TOKEN is unset
    delete process.env['PINGU_BOOTSTRAP_TOKEN'];
    const disabledRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      payload: { name: 'New Tenant' },
    });
    assert.equal(disabledRes.statusCode, 403);

    // Enabled when PINGU_BOOTSTRAP_TOKEN >= 16 chars
    process.env['PINGU_BOOTSTRAP_TOKEN'] = 'bootstrap_secret_token_123';
    const wrongTok = await ctx.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      headers: { 'x-bootstrap-token': 'wrong' },
      payload: { name: 'New Tenant' },
    });
    assert.equal(wrongTok.statusCode, 403);

    const createdRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      headers: { 'x-bootstrap-token': 'bootstrap_secret_token_123' },
      payload: { name: 'Acme Launch Corp', role: 'ADMIN' },
    });
    assert.equal(createdRes.statusCode, 201);
    const created = createdRes.json() as { tenant_id: string; api_key: string };
    assert.ok(created.tenant_id.startsWith('ten_'));
    assert.ok(created.api_key.startsWith('pingu_'));

    // Provisioned key can access tenant endpoints and has seeded providers
    const provRes = await ctx.app.inject({
      method: 'GET',
      url: '/v1/providers',
      headers: { authorization: `Bearer ${created.api_key}` },
    });
    assert.equal(provRes.statusCode, 200);
    assert.equal(provRes.json().items.length, 3);
  });

  it('retries transient outbound webhook failures, records delivery logs, and supports secret rotation', async () => {
    let calls = 0;
    const ctx = await buildPinguServer({
      dbPath: ':memory:',
      pollIntervalMs: 50,
      timeScaleMs: 20,
      outboundWebhookTimeoutMs: 500,
      outboundFetch: (async () => {
        calls += 1;
        if (calls < 3) {
          return new Response('temporary outage', { status: 503 });
        }
        return new Response('ok', { status: 200 });
      }) as typeof globalThis.fetch,
    });
    contexts.push(ctx);

    await ctx.app.inject({
      method: 'PUT',
      url: '/v1/tenant/webhook',
      headers: DEV_AUTH,
      payload: { webhook_url: 'https://hooks.example.com/retry' },
    });

    const rotRes = await ctx.app.inject({
      method: 'POST',
      url: '/v1/tenant/webhook/rotate-secret',
      headers: DEV_AUTH,
    });
    assert.equal(rotRes.statusCode, 200);
    assert.ok((rotRes.json().webhook_secret as string).startsWith('whsec_'));

    await ctx.app.inject({
      method: 'POST',
      url: '/v1/notifications',
      headers: DEV_AUTH,
      payload: {
        policy_id: 'pol_payment_alert',
        recipient: { phone_whatsapp: '+919876543210' },
      },
    });

    await waitFor(async () => {
      const deliv = (
        await ctx.app.inject({
          method: 'GET',
          url: '/v1/tenant/webhook/deliveries',
          headers: DEV_AUTH,
        })
      ).json();
      return deliv.items.length >= 1;
    });

    const deliveries = (
      await ctx.app.inject({
        method: 'GET',
        url: '/v1/tenant/webhook/deliveries',
        headers: DEV_AUTH,
      })
    ).json().items as Array<{ status: string; http_status: number; attempt_count: number }>;

    assert.equal(deliveries[0]?.status, 'DELIVERED');
    assert.equal(deliveries[0]?.http_status, 200);
    assert.equal(deliveries[0]?.attempt_count, 3);
  });

  it('exposes Prometheus /metrics and enforces PINGU_METRICS_TOKEN when set', async () => {
    const ctx = await buildPinguServer({ dbPath: ':memory:', startScheduler: false });
    contexts.push(ctx);

    const openMetrics = await ctx.app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(openMetrics.statusCode, 200);
    assert.ok(openMetrics.body.includes('pingu_process_uptime_seconds'));
    assert.ok(openMetrics.body.includes('pingu_provider_circuit_state'));

    process.env['PINGU_METRICS_TOKEN'] = 'prom_scrape_secret';
    const denied = await ctx.app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(denied.statusCode, 401);

    const allowed = await ctx.app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: 'Bearer prom_scrape_secret' },
    });
    assert.equal(allowed.statusCode, 200);
  });
});
