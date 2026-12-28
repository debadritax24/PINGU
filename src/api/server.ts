import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { CHANNEL_ADAPTERS } from '../adapters/channelAdapters.ts';
import { PinguDatabase } from '../db/database.ts';
import { ProviderCircuitBreaker } from '../engine/circuitBreaker.ts';
import { computeNextRunAfter } from '../engine/cron.ts';
import { NotificationOrchestrator } from '../engine/orchestrator.ts';
import type {
  ApiKeyRole,
  Channel,
  JobStatus,
  NotificationPayload,
  PolicyPriority,
  RecipientInfo,
  RecurringSchedule,
  SimulationMode,
} from '../types.ts';
import {
  requireAuth,
  requireRole,
  TenantRateLimiter,
  verifyInboundWebhookSignature,
} from './security.ts';

export interface BuildServerOptions {
  dbPath?: string;
  pollIntervalMs?: number;
  timeScaleMs?: number;
  startScheduler?: boolean;
  rateLimitMax?: number;
}

export interface PinguAppContext {
  app: FastifyInstance;
  db: PinguDatabase;
  breaker: ProviderCircuitBreaker;
  orchestrator: NotificationOrchestrator;
}

export async function buildPinguServer(options: BuildServerOptions = {}): Promise<PinguAppContext> {
  const db = new PinguDatabase(options.dbPath ?? path.resolve(process.cwd(), 'data', 'pingu.db'));
  const breaker = new ProviderCircuitBreaker({ db });
  const orchestrator = new NotificationOrchestrator(db, breaker, {
    pollIntervalMs: options.pollIntervalMs ?? 1000,
    timeScaleMs: options.timeScaleMs ?? 1000,
  });

  const rateLimiter = new TenantRateLimiter(
    options.rateLimitMax ?? Number(process.env['PINGU_RATE_LIMIT_MAX'] ?? 600),
    60_000
  );

  const app = Fastify({
    logger: false,
    bodyLimit: 256 * 1024, // 256 KB request size limit
  });
  await app.register(cors, { origin: true });

  // Preserve raw body for webhook signature verification (Svix, Twilio, Meta)
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (!request.url.startsWith('/v1/webhooks/inbound/')) {
      return payload;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of payload) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBuffer = Buffer.concat(chunks);
    request.rawBody = rawBuffer.toString('utf8');
    const { Readable } = await import('node:stream');
    return Readable.from(rawBuffer);
  });

  // Support application/x-www-form-urlencoded for Twilio status callbacks
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    const params = new URLSearchParams(body as string);
    const obj: Record<string, string> = {};
    for (const [k, v] of params.entries()) {
      obj[k] = v;
    }
    done(null, obj);
  });

  // Serve built React dashboard if present
  const webDistDir = path.resolve(process.cwd(), 'dist', 'web');
  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/v1/') || request.url.startsWith('/health') || request.url.startsWith('/ready')) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Route not found' },
        });
      }
      return reply.sendFile('index.html');
    });
  }

  // Standard HTTP security headers
  app.addHook('onSend', async (_request, reply) => {
    void reply.header('X-Content-Type-Options', 'nosniff');
    void reply.header('X-Frame-Options', 'DENY');
    void reply.header('Referrer-Policy', 'no-referrer');
  });

  // Enforce Bearer API Key authentication & per-tenant rate limiting on /v1/*
  app.addHook('onRequest', requireAuth(db, rateLimiter));

  // Unified error handler with 500 error redaction
  app.setErrorHandler((error, _req, reply) => {
    const typed = error as Error & { statusCode?: number; code?: string };
    const statusCode = typed.statusCode ?? 500;
    const code = typed.code ?? (statusCode === 400 ? 'INVALID_REQUEST' : 'INTERNAL_ERROR');
    const message =
      statusCode >= 500 ? 'Internal server error' : typed.message || 'Unexpected request error';
    void reply.status(statusCode).send({
      error: { code, message },
    });
  });

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'pingu',
      uptime_sec: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  });

  app.get('/ready', async (_request, reply) => {
    try {
      db.db.prepare('SELECT 1').get();
      return {
        status: 'ready',
        service: 'pingu',
        timestamp: new Date().toISOString(),
      };
    } catch {
      return reply.status(503).send({
        status: 'unavailable',
        service: 'pingu',
      });
    }
  });

  // 0. Auth & Tenant Management API
  app.get('/v1/auth/keys', async (request) => {
    return { items: db.listApiKeys(request.auth!.tenantId) };
  });

  app.post(
    '/v1/auth/keys',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        name?: string;
        role?: ApiKeyRole;
        expires_at?: string | null;
      };
      if (!body.name?.trim()) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'name is required' },
        });
      }
      const role: ApiKeyRole =
        body.role === 'ADMIN' || body.role === 'DEVELOPER' || body.role === 'VIEWER'
          ? body.role
          : 'DEVELOPER';
      const created = db.createApiKey({
        tenant_id: request.auth!.tenantId,
        name: body.name.trim(),
        role,
        expires_at: body.expires_at ?? null,
      });
      return reply.status(201).send(created);
    }
  );

  app.post(
    '/v1/auth/keys/:id/rotate',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const rotated = db.rotateApiKey(request.auth!.tenantId, id);
      if (!rotated) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `API key "${id}" not found` },
        });
      }
      return rotated;
    }
  );

  app.post(
    '/v1/auth/keys/:id/revoke',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const revoked = db.revokeApiKey(request.auth!.tenantId, id);
      if (!revoked) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Active API key "${id}" not found` },
        });
      }
      return { id, revoked: true };
    }
  );

  app.get('/v1/tenant', async (request, reply) => {
    const t = db.getTenant(request.auth!.tenantId);
    if (!t) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Tenant not found' } });
    }
    return {
      id: t.id,
      name: t.name,
      webhook_url: t.webhook_url,
      created_at: t.created_at,
    };
  });

  app.put(
    '/v1/tenant/webhook',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as { webhook_url?: string | null };
      if (body.webhook_url) {
        try {
          const parsed = new URL(body.webhook_url);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Invalid protocol');
          }
        } catch {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'webhook_url must be a valid http(s) URL' },
          });
        }
      }
      db.updateTenantWebhook(request.auth!.tenantId, body.webhook_url ?? null);
      return { webhook_url: body.webhook_url ?? null };
    }
  );

  // 1. Notifications API
  app.post(
    '/v1/notifications',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const policyId = String(body['policy_id'] ?? '').trim();
      const recipient = (body['recipient'] ?? {}) as RecipientInfo;

      if (!policyId || !body['recipient']) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'policy_id and recipient are required' },
        });
      }

      const policy = db.getPolicy(policyId);
      if (!policy || policy.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Fallback policy "${policyId}" not found` },
        });
      }

      const headerIdem = request.headers['idempotency-key'];
      const idempotencyKey =
        typeof headerIdem === 'string' && headerIdem.trim()
          ? headerIdem.trim()
          : typeof body['idempotency_key'] === 'string'
            ? body['idempotency_key'].trim()
            : null;

      const { job, deduplicated } = await orchestrator.scheduleNotification({
        tenant_id: request.auth!.tenantId,
        idempotency_key: idempotencyKey,
        policy_id: policyId,
        template_id: body['template_id'] ? String(body['template_id']) : null,
        scheduled_at: body['scheduled_at'] ? String(body['scheduled_at']) : null,
        expires_at: body['expires_at'] ? String(body['expires_at']) : null,
        recipient,
        variables: (body['variables'] as Record<string, string> | undefined) ?? {},
        message_override: body['message_override'] as NotificationPayload['message_override'],
        metadata: (body['metadata'] as Record<string, unknown> | undefined) ?? {},
      });

      return reply.status(deduplicated ? 200 : 202).send({
        notification_id: job.id,
        status: job.status,
        policy_id: job.policy_id,
        scheduled_at: job.scheduled_at,
        created_at: job.created_at,
        deduplicated,
      });
    }
  );

  app.get('/v1/notifications', async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const jobs = db.listJobs({
      tenantId: request.auth!.tenantId,
      status: q['status'] as JobStatus | undefined,
      channel: q['channel'] as Channel | undefined,
      limit: q['limit'] ? Number(q['limit']) : 50,
    });
    return { items: jobs };
  });

  app.get('/v1/notifications/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = db.getJob(id);
    if (!job || job.tenant_id !== request.auth!.tenantId) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: `Notification "${id}" not found` },
      });
    }
    const attempts = db.listAttemptsForJob(id);
    const timeline = db.listLogsForJob(id);
    return {
      ...job,
      notification_id: job.id,
      attempts,
      timeline,
    };
  });

  app.patch(
    '/v1/notifications/:id',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const job = db.getJob(id);
      if (!job || job.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Notification "${id}" not found` },
        });
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      if (!body['scheduled_at']) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'scheduled_at is required' },
        });
      }
      const updated = await orchestrator.rescheduleNotification(id, String(body['scheduled_at']));
      return { notification_id: updated.id, status: updated.status, scheduled_at: updated.scheduled_at };
    }
  );

  app.post(
    '/v1/notifications/:id/cancel',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const job = db.getJob(id);
      if (!job || job.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Notification "${id}" not found` },
        });
      }
      const canceled = await orchestrator.cancelNotification(id);
      return { notification_id: canceled.id, status: canceled.status, completed_at: canceled.completed_at };
    }
  );

  app.post(
    '/v1/notifications/:id/reconcile',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const job = db.getJob(id);
      if (!job || job.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Notification "${id}" not found` },
        });
      }
      const body = (request.body ?? {}) as { resolution?: 'delivered' | 'failed'; reason?: string };
      if (body.resolution !== 'delivered' && body.resolution !== 'failed') {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'resolution must be "delivered" or "failed"' },
        });
      }
      const updated = await orchestrator.reconcileJob(id, body.resolution, body.reason);
      return {
        notification_id: updated.id,
        status: updated.status,
        delivered_channel: updated.delivered_channel,
      };
    }
  );

  // 2. Fallback Policies API
  app.get('/v1/policies', async (request) => {
    return { items: db.listPolicies(request.auth!.tenantId) };
  });

  app.post(
    '/v1/policies',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        name?: string;
        priority?: PolicyPriority;
        treat_unacked_as_failure?: boolean;
        respect_quiet_hours?: boolean;
        steps?: Array<{
          channel: Channel;
          provider_config_id?: string;
          max_retries?: number;
          base_delay_sec?: number;
          max_backoff_sec?: number;
          ack_timeout_sec?: number;
        }>;
      };

      if (!body.name || !Array.isArray(body.steps) || body.steps.length === 0) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'name and non-empty steps array are required' },
        });
      }

      const created = db.createPolicy({
        tenant_id: request.auth!.tenantId,
        name: body.name,
        priority: body.priority ?? 'NORMAL',
        treat_unacked_as_failure: body.treat_unacked_as_failure ?? true,
        respect_quiet_hours: body.respect_quiet_hours ?? false,
        steps: body.steps.map((s) => ({
          channel: s.channel,
          provider_config_id: s.provider_config_id,
          max_retries: s.max_retries ?? 2,
          base_delay_sec: s.base_delay_sec ?? 5,
          max_backoff_sec: s.max_backoff_sec ?? 30,
          ack_timeout_sec: s.ack_timeout_sec ?? 30,
        })),
      });

      return reply.status(201).send(created);
    }
  );

  app.patch(
    '/v1/policies/:id',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as {
        name?: string;
        priority?: PolicyPriority;
        treat_unacked_as_failure?: boolean;
        respect_quiet_hours?: boolean;
        steps?: Array<{
          channel: Channel;
          provider_config_id?: string;
          max_retries: number;
          base_delay_sec: number;
          max_backoff_sec: number;
          ack_timeout_sec: number;
        }>;
      };
      const updated = db.updatePolicy(id, request.auth!.tenantId, body);
      if (!updated) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Policy not found' } });
      }
      return updated;
    }
  );

  app.delete(
    '/v1/policies/:id',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = db.deletePolicy(id, request.auth!.tenantId);
      if (res.inUse) {
        return reply.status(409).send({
          error: { code: 'STATE_CONFLICT', message: 'Policy is referenced by existing notifications or schedules' },
        });
      }
      if (!res.deleted) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Policy not found' } });
      }
      return { id, deleted: true };
    }
  );

  // 3. Templates API
  app.get('/v1/templates', async (request) => {
    return { items: db.listTemplates(request.auth!.tenantId) };
  });

  app.post(
    '/v1/templates',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        slug?: string;
        name?: string;
        channel_variants?: Record<string, { subject?: string; body: string; provider_template_id?: string }>;
      };
      if (!body.slug || !body.name || !body.channel_variants) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'slug, name, and channel_variants are required' },
        });
      }
      const created = db.createTemplate({
        tenant_id: request.auth!.tenantId,
        slug: body.slug,
        name: body.name,
        channel_variants: body.channel_variants,
      });
      return reply.status(201).send(created);
    }
  );

  app.patch(
    '/v1/templates/:id',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as {
        name?: string;
        slug?: string;
        channel_variants?: Record<string, { subject?: string; body: string; provider_template_id?: string }>;
      };
      const updated = db.updateTemplate(id, request.auth!.tenantId, body);
      if (!updated) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Template not found' } });
      }
      return updated;
    }
  );

  app.delete(
    '/v1/templates/:id',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = db.deleteTemplate(id, request.auth!.tenantId);
      if (res.inUse) {
        return reply.status(409).send({
          error: { code: 'STATE_CONFLICT', message: 'Template is referenced by existing notifications' },
        });
      }
      if (!res.deleted) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Template not found' } });
      }
      return { id, deleted: true };
    }
  );

  // 4. Recurring Schedules API
  app.get('/v1/schedules', async (request) => {
    return { items: db.listRecurringSchedules(request.auth!.tenantId) };
  });

  app.post(
    '/v1/schedules',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        name?: string;
        policy_id?: string;
        template_id?: string | null;
        cron_expression?: string;
        timezone?: string;
        recipient?: RecipientInfo;
        variables?: Record<string, string>;
      };

      if (!body.policy_id || !body.cron_expression || !body.recipient) {
        return reply.status(400).send({
          error: {
            code: 'INVALID_REQUEST',
            message: 'policy_id, cron_expression, and recipient are required',
          },
        });
      }

      const tz = body.timezone ?? 'UTC';
      let nextRun: Date;
      try {
        nextRun = computeNextRunAfter(body.cron_expression, new Date(), tz);
      } catch (err) {
        return reply.status(400).send({
          error: {
            code: 'INVALID_REQUEST',
            message: err instanceof Error ? err.message : 'Invalid cron_expression or timezone',
          },
        });
      }
      const schedule: RecurringSchedule = {
        id: `sch_${crypto.randomBytes(6).toString('hex')}`,
        tenant_id: request.auth!.tenantId,
        name: body.name ?? `Schedule (${body.cron_expression})`,
        cron_expression: body.cron_expression,
        timezone: tz,
        policy_id: body.policy_id,
        template_id: body.template_id ?? null,
        recipient: body.recipient,
        payload: { variables: body.variables ?? {} },
        next_run_at: nextRun.toISOString(),
        status: 'ACTIVE',
        created_at: new Date().toISOString(),
      };
      db.insertRecurringSchedule(schedule);
      return reply.status(201).send(schedule);
    }
  );

  app.post(
    '/v1/schedules/:id/pause',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const sched = db.getRecurringSchedule(id);
      if (!sched || sched.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Schedule not found' } });
      }
      db.updateRecurringSchedule(id, { status: 'PAUSED' });
      return db.getRecurringSchedule(id);
    }
  );

  app.post(
    '/v1/schedules/:id/resume',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const sched = db.getRecurringSchedule(id);
      if (!sched || sched.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Schedule not found' } });
      }
      const nextRun = computeNextRunAfter(sched.cron_expression, new Date(), sched.timezone);
      db.updateRecurringSchedule(id, { status: 'ACTIVE', next_run_at: nextRun.toISOString() });
      return db.getRecurringSchedule(id);
    }
  );

  // 5. Delivery Logs & Analytics API
  app.get('/v1/logs', async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const logs = db.queryLogs({
      tenantId: request.auth!.tenantId,
      event_type: q['event_type'],
      channel: q['channel'] as Channel | undefined,
      job_id: q['job_id'],
      limit: q['limit'] ? Number(q['limit']) : 100,
    });
    return { items: logs };
  });

  app.get('/v1/analytics/summary', async (request) => {
    return db.getAnalyticsSummary(request.auth!.tenantId);
  });

  // 6. Provider Health & Failure Simulation API
  app.get('/v1/providers/health', async (request) => {
    const providers = db.listProviders(request.auth!.tenantId);
    return { items: breaker.getHealthStatuses(providers) };
  });

  app.post(
    '/v1/providers/:providerId/simulate',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const { providerId } = request.params as { providerId: string };
      const body = (request.body ?? {}) as { mode?: SimulationMode };
      const providers = db.listProviders(request.auth!.tenantId);
      const match = providers.find(
        (p) => p.id === providerId || p.provider_name === providerId || p.channel === providerId
      );
      if (!match) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Provider "${providerId}" not found` },
        });
      }
      if (CHANNEL_ADAPTERS[match.channel].getMode() === 'REAL') {
        return reply.status(409).send({
          error: {
            code: 'SIMULATION_BLOCKED_IN_REAL_MODE',
            message: `Cannot inject faults into ${match.channel} while it is in REAL mode`,
          },
        });
      }
      const mode = body.mode ?? 'NORMAL';
      breaker.setSimulationMode(match.id, mode);
      return {
        provider_config_id: match.id,
        provider_name: match.provider_name,
        channel: match.channel,
        simulation_mode: mode,
      };
    }
  );

  // Encrypted per-tenant provider credentials (write-only; never returned in GET responses)
  app.put(
    '/v1/providers/:providerId/credentials',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const { providerId } = request.params as { providerId: string };
      const body = (request.body ?? {}) as { credentials?: Record<string, string> };
      const providers = db.listProviders(request.auth!.tenantId);
      const match = providers.find(
        (p) => p.id === providerId || p.provider_name === providerId || p.channel === providerId
      );
      if (!match) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Provider "${providerId}" not found` },
        });
      }
      if (!body.credentials || typeof body.credentials !== 'object') {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'credentials object is required' },
        });
      }
      const sanitized: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.credentials)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          sanitized[k.trim()] = v.trim();
        }
      }
      if (Object.keys(sanitized).length === 0) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'At least one non-empty credential field is required' },
        });
      }
      const ok = db.setProviderCredentials(request.auth!.tenantId, match.id, sanitized);
      if (!ok) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Provider not found' } });
      }
      return {
        provider_config_id: match.id,
        provider_name: match.provider_name,
        channel: match.channel,
        configured: true,
        has_tenant_credentials: true,
      };
    }
  );

  app.delete(
    '/v1/providers/:providerId/credentials',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const { providerId } = request.params as { providerId: string };
      const providers = db.listProviders(request.auth!.tenantId);
      const match = providers.find(
        (p) => p.id === providerId || p.provider_name === providerId || p.channel === providerId
      );
      if (!match) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Provider "${providerId}" not found` },
        });
      }
      db.clearProviderCredentials(request.auth!.tenantId, match.id);
      return {
        provider_config_id: match.id,
        cleared: true,
        has_tenant_credentials: false,
      };
    }
  );

  // 7. Live Fallback Simulator API (uses real NotificationOrchestrator in MOCK mode only)
  app.get('/v1/simulator/runs', async (request) => {
    return { items: db.listSimulatorRuns(request.auth!.tenantId) };
  });

  app.post(
    '/v1/simulator/reset',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request) => {
      const providers = db.listProviders(request.auth!.tenantId);
      for (const p of providers) {
        if (CHANNEL_ADAPTERS[p.channel].getMode() !== 'REAL') {
          breaker.setSimulationMode(p.id, 'NORMAL');
        }
      }
      return { reset: true };
    }
  );

  app.post(
    '/v1/simulator/run',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as {
        scenario_id?: string;
        policy_id?: string;
        recipient?: RecipientInfo;
        variables?: Record<string, string>;
        custom_message?: string;
      };
      const scenario = body.scenario_id ?? 'A_EMAIL_SUCCESS';
      const tenantId = request.auth!.tenantId;

      const policies = db.listPolicies(tenantId);
      const chosenPolicy =
        (body.policy_id ? policies.find((p) => p.id === body.policy_id) : undefined) ??
        policies.find((p) => p.id === 'pol_sim_email_sms_wa') ??
        policies[0];

      if (!chosenPolicy) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'No fallback policy available for tenant' },
        });
      }

      // Safety guard: never run simulator if any channel in policy is in REAL mode
      for (const step of chosenPolicy.steps) {
        if (CHANNEL_ADAPTERS[step.channel].getMode() === 'REAL') {
          return reply.status(409).send({
            error: {
              code: 'SIMULATOR_BLOCKED_IN_REAL_MODE',
              message: `Simulator cannot run while ${step.channel} is configured in REAL mode`,
            },
          });
        }
      }

      const providers = db.listProviders(tenantId);
      const emailProv = providers.find((p) => p.channel === 'email');
      for (const p of providers) {
        breaker.setSimulationMode(p.id, 'NORMAL');
      }

      let recipient: RecipientInfo = {
        email: body.recipient?.email || 'alex@sim.pingu',
        phone_sms: body.recipient?.phone_sms || '+15550001001',
        phone_whatsapp: body.recipient?.phone_whatsapp || '+15550001001',
        timezone: body.recipient?.timezone || 'UTC',
      };

      if (scenario === 'B_EMAIL_FAIL_SMS_OK') {
        recipient = { ...recipient, email: 'bounce@sim.pingu' };
      } else if (scenario === 'C_EMAIL_SMS_FAIL_WA_OK') {
        recipient = { ...recipient, email: 'bounce@sim.pingu', phone_sms: '+15550000002' };
      } else if (scenario === 'D_ALL_FAIL') {
        recipient = {
          ...recipient,
          email: 'bounce@sim.pingu',
          phone_sms: '+15550000002',
          phone_whatsapp: '+15550000001',
        };
      } else if (scenario === 'E_RETRY_RECOVER') {
        recipient = { ...recipient, email: 'retry.alex@sim.pingu' };
      } else if (scenario === 'F_UNKNOWN_OUTCOME') {
        recipient = { ...recipient, email: 'uncertain@sim.pingu' };
      } else if (scenario === 'G_RESTART_RECOVERY') {
        recipient = { ...recipient, email: 'async@sim.pingu' };
      } else if (scenario === 'H_CIRCUIT_BREAKER_RECOVERY' && emailProv) {
        breaker.setSimulationMode(emailProv.id, 'PROVIDER_OUTAGE');
      }

      const messageOverride = body.custom_message?.trim()
        ? {
            email: { subject: `[SIMULATOR] ${scenario}`, body: body.custom_message.trim() },
            sms: { body: body.custom_message.trim() },
            whatsapp: { body: body.custom_message.trim() },
          }
        : undefined;

      const { job } = await orchestrator.scheduleNotification({
        tenant_id: tenantId,
        policy_id: chosenPolicy.id,
        template_id: messageOverride ? null : 'tpl_appointment_reminder',
        recipient,
        variables: {
          customer_name: 'Simulator User',
          event_name: `Scenario ${scenario}`,
          date_time: new Date().toLocaleTimeString(),
          location: 'PINGU Lab',
          ...(body.variables ?? {}),
        },
        message_override: messageOverride,
        metadata: { is_simulator: true, scenario_id: scenario },
      });

      if (scenario === 'G_RESTART_RECOVERY') {
        setTimeout(() => {
          void orchestrator.recoverPendingJobs();
        }, 120);
      }

      let recoveryJobId: string | null = null;
      if (scenario === 'H_CIRCUIT_BREAKER_RECOVERY' && emailProv) {
        await new Promise((r) => setTimeout(r, 150));
        breaker.setSimulationMode(emailProv.id, 'NORMAL');
        const recovered = await orchestrator.scheduleNotification({
          tenant_id: tenantId,
          policy_id: chosenPolicy.id,
          template_id: 'tpl_appointment_reminder',
          recipient: { ...recipient, email: 'recovered@sim.pingu' },
          variables: {
            customer_name: 'Simulator User',
            event_name: 'Circuit Recovered Probe',
            date_time: new Date().toLocaleTimeString(),
            location: 'PINGU Lab',
          },
          metadata: { is_simulator: true, scenario_id: `${scenario}_RECOVERED` },
        });
        recoveryJobId = recovered.job.id;
      }

      return reply.status(202).send({
        notification_id: job.id,
        scenario_id: scenario,
        policy_id: chosenPolicy.id,
        recovery_job_id: recoveryJobId,
        simulated: true,
      });
    }
  );

  // 8. Inbound Provider Webhook Ingestor (provider-specific signature + replay verified)
  app.get('/v1/webhooks/inbound/:provider', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const mode = q['hub.mode'];
    const token = q['hub.verify_token'];
    const challenge = q['hub.challenge'];
    const expectedToken = (process.env['META_WA_VERIFY_TOKEN'] ?? '').trim();

    if (mode === 'subscribe' && challenge && (!expectedToken || token === expectedToken)) {
      return reply.type('text/plain').send(challenge);
    }
    return reply.status(403).send({
      error: { code: 'FORBIDDEN', message: 'Webhook verification challenge failed' },
    });
  });

  app.post('/v1/webhooks/inbound/:provider', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    const rawBody = request.rawBody ?? JSON.stringify(body);
    const sigCheck = verifyInboundWebhookSignature(request, provider, rawBody);
    if (!sigCheck.ok) {
      return reply.status(401).send({
        error: {
          code: 'INVALID_WEBHOOK_SIGNATURE',
          message: sigCheck.reason ?? 'Invalid webhook signature',
        },
      });
    }
    return orchestrator.handleInboundWebhook(provider, body);
  });

  if (options.startScheduler !== false) {
    orchestrator.start();
  }

  app.addHook('onClose', async () => {
    await orchestrator.stop();
    db.close();
  });

  return { app, db, breaker, orchestrator };
}
