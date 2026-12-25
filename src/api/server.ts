import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_TENANT_ID, PinguDatabase } from '../db/database.ts';
import { ProviderCircuitBreaker } from '../engine/circuitBreaker.ts';
import { computeNextRunAfter } from '../engine/cron.ts';
import { NotificationOrchestrator } from '../engine/orchestrator.ts';
import type {
  Channel,
  JobStatus,
  NotificationPayload,
  PolicyPriority,
  RecipientInfo,
  RecurringSchedule,
  SimulationMode,
} from '../types.ts';

export interface BuildServerOptions {
  dbPath?: string;
  pollIntervalMs?: number;
  timeScaleMs?: number;
  startScheduler?: boolean;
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

  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true });

  // Serve built React dashboard if present
  const webDistDir = path.resolve(process.cwd(), 'dist', 'web');
  if (fs.existsSync(webDistDir)) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
    });
  }

  // Unified error handler matching docs/API_SPEC.md
  app.setErrorHandler((error, _req, reply) => {
    const typed = error as Error & { statusCode?: number; code?: string };
    const statusCode = typed.statusCode ?? 500;
    const code = typed.code ?? (statusCode === 400 ? 'INVALID_REQUEST' : 'INTERNAL_ERROR');
    void reply.status(statusCode).send({
      error: {
        code,
        message: typed.message || 'Unexpected error',
      },
    });
  });

  app.get('/health', async () => {
    return {
      status: 'ok',
      service: 'pingu',
      timestamp: new Date().toISOString(),
    };
  });

  // 1. Notifications API
  app.post('/v1/notifications', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>;
    const policyId = String(body['policy_id'] ?? '').trim();
    const recipient = (body['recipient'] ?? {}) as RecipientInfo;

    if (!policyId || !body['recipient']) {
      return reply.status(400).send({
        error: { code: 'INVALID_REQUEST', message: 'policy_id and recipient are required' },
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
  });

  app.get('/v1/notifications', async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const jobs = db.listJobs({
      status: q['status'] as JobStatus | undefined,
      channel: q['channel'] as Channel | undefined,
      limit: q['limit'] ? Number(q['limit']) : 50,
    });
    return { items: jobs };
  });

  app.get('/v1/notifications/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = db.getJob(id);
    if (!job) {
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

  app.patch('/v1/notifications/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (!body['scheduled_at']) {
      return reply.status(400).send({
        error: { code: 'INVALID_REQUEST', message: 'scheduled_at is required' },
      });
    }
    const updated = await orchestrator.rescheduleNotification(id, String(body['scheduled_at']));
    return { notification_id: updated.id, status: updated.status, scheduled_at: updated.scheduled_at };
  });

  app.post('/v1/notifications/:id/cancel', async (request) => {
    const { id } = request.params as { id: string };
    const canceled = await orchestrator.cancelNotification(id);
    return { notification_id: canceled.id, status: canceled.status, completed_at: canceled.completed_at };
  });

  app.post('/v1/notifications/:id/reconcile', async (request, reply) => {
    const { id } = request.params as { id: string };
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
  });

  // 2. Fallback Policies API
  app.get('/v1/policies', async () => {
    return { items: db.listPolicies() };
  });

  app.post('/v1/policies', async (request, reply) => {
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
  });

  // 3. Templates API
  app.get('/v1/templates', async () => {
    return { items: db.listTemplates() };
  });

  app.post('/v1/templates', async (request, reply) => {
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
      slug: body.slug,
      name: body.name,
      channel_variants: body.channel_variants,
    });
    return reply.status(201).send(created);
  });

  // 4. Recurring Schedules API
  app.get('/v1/schedules', async () => {
    return { items: db.listRecurringSchedules() };
  });

  app.post('/v1/schedules', async (request, reply) => {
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
    const nextRun = computeNextRunAfter(body.cron_expression, new Date(), tz);
    const schedule: RecurringSchedule = {
      id: `sch_${crypto.randomBytes(6).toString('hex')}`,
      tenant_id: DEFAULT_TENANT_ID,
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
  });

  app.post('/v1/schedules/:id/pause', async (request, reply) => {
    const { id } = request.params as { id: string };
    const sched = db.getRecurringSchedule(id);
    if (!sched) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Schedule not found' } });
    }
    db.updateRecurringSchedule(id, { status: 'PAUSED' });
    return db.getRecurringSchedule(id);
  });

  app.post('/v1/schedules/:id/resume', async (request, reply) => {
    const { id } = request.params as { id: string };
    const sched = db.getRecurringSchedule(id);
    if (!sched) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Schedule not found' } });
    }
    const nextRun = computeNextRunAfter(sched.cron_expression, new Date(), sched.timezone);
    db.updateRecurringSchedule(id, { status: 'ACTIVE', next_run_at: nextRun.toISOString() });
    return db.getRecurringSchedule(id);
  });

  // 5. Delivery Logs & Analytics API
  app.get('/v1/logs', async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const logs = db.queryLogs({
      event_type: q['event_type'],
      channel: q['channel'] as Channel | undefined,
      job_id: q['job_id'],
      limit: q['limit'] ? Number(q['limit']) : 100,
    });
    return { items: logs };
  });

  app.get('/v1/analytics/summary', async () => {
    return db.getAnalyticsSummary();
  });

  // 6. Provider Health & Failure Simulation API
  app.get('/v1/providers/health', async () => {
    const providers = db.listProviders();
    return { items: breaker.getHealthStatuses(providers) };
  });

  app.post('/v1/providers/:providerId/simulate', async (request, reply) => {
    const { providerId } = request.params as { providerId: string };
    const body = (request.body ?? {}) as { mode?: SimulationMode };
    const providers = db.listProviders();
    const match = providers.find(
      (p) => p.id === providerId || p.provider_name === providerId || p.channel === providerId
    );
    if (!match) {
      return reply.status(404).send({
        error: { code: 'NOT_FOUND', message: `Provider "${providerId}" not found` },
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
  });

  // 7. Inbound Provider Webhook Ingestor
  app.post('/v1/webhooks/inbound/:provider', async (request) => {
    const { provider } = request.params as { provider: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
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
