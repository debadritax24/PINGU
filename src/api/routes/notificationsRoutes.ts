import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PinguDatabase } from '../../db/database.ts';
import { computeNextRunAfter } from '../../engine/cron.ts';
import type { NotificationOrchestrator } from '../../engine/orchestrator.ts';
import type {
  Channel,
  JobStatus,
  NotificationPayload,
  PolicyPriority,
  RecipientInfo,
  RecurringSchedule,
} from '../../shared/types.ts';
import { requireRole } from '../middleware/auth.ts';

function parsePositiveLimitQuery(raw: string | undefined): { valid: true; value?: number } | { valid: false } {
  if (raw === undefined || raw === '') return { valid: true, value: undefined };
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    return { valid: false };
  }
  return { valid: true, value: n };
}

export function registerNotificationRoutes(
  app: FastifyInstance,
  db: PinguDatabase,
  orchestrator: NotificationOrchestrator
): void {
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

      const templateId = body['template_id'] ? String(body['template_id']).trim() : null;
      if (templateId) {
        const tpl = db.getTemplate(templateId);
        if (!tpl || tpl.tenant_id !== request.auth!.tenantId) {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: `Template "${templateId}" not found` },
          });
        }
      }

      let expiresAt: string | null = null;
      if (body['expires_at'] !== undefined && body['expires_at'] !== null && body['expires_at'] !== '') {
        if (typeof body['expires_at'] !== 'string') {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'expires_at must be a valid ISO-8601 timestamp' },
          });
        }
        const parsedExp = new Date(body['expires_at']);
        if (Number.isNaN(parsedExp.getTime())) {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'expires_at must be a valid ISO-8601 timestamp' },
          });
        }
        expiresAt = parsedExp.toISOString();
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
        template_id: templateId,
        scheduled_at: body['scheduled_at'] ? String(body['scheduled_at']) : null,
        expires_at: expiresAt,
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

  app.get('/v1/notifications', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const parsedLimit = parsePositiveLimitQuery(q['limit']);
    if (!parsedLimit.valid) {
      return reply.status(400).send({
        error: { code: 'INVALID_REQUEST', message: 'limit must be a positive integer' },
      });
    }
    const jobs = db.listJobs({
      tenantId: request.auth!.tenantId,
      status: q['status'] as JobStatus | undefined,
      channel: q['channel'] as Channel | undefined,
      limit: parsedLimit.value ?? 50,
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

      const policy = db.getPolicy(body.policy_id);
      if (!policy || policy.tenant_id !== request.auth!.tenantId) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: `Fallback policy "${body.policy_id}" not found` },
        });
      }

      const templateId = body.template_id ? String(body.template_id).trim() : null;
      if (templateId) {
        const tpl = db.getTemplate(templateId);
        if (!tpl || tpl.tenant_id !== request.auth!.tenantId) {
          return reply.status(404).send({
            error: { code: 'NOT_FOUND', message: `Template "${templateId}" not found` },
          });
        }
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
        template_id: templateId,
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
  app.get('/v1/logs', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const parsedLimit = parsePositiveLimitQuery(q['limit']);
    if (!parsedLimit.valid) {
      return reply.status(400).send({
        error: { code: 'INVALID_REQUEST', message: 'limit must be a positive integer' },
      });
    }
    const logs = db.queryLogs({
      tenantId: request.auth!.tenantId,
      event_type: q['event_type'],
      channel: q['channel'] as Channel | undefined,
      job_id: q['job_id'],
      limit: parsedLimit.value ?? 100,
    });
    return { items: logs };
  });

  app.get('/v1/analytics/summary', async (request) => {
    return db.getAnalyticsSummary(request.auth!.tenantId);
  });
}
