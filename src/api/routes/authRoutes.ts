import type { FastifyInstance } from 'fastify';
import type { PinguDatabase } from '../../db/database.ts';
import { validateOutboundWebhookUrl } from '../../security/ssrf.ts';
import { timingSafeEqualStrings } from '../../security/webhookAuth.ts';
import type { ApiKeyRole } from '../../shared/types.ts';
import { requireRole } from '../middleware/auth.ts';

export function registerAuthRoutes(app: FastifyInstance, db: PinguDatabase): void {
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

      let normalizedExpiresAt: string | null = null;
      if (body.expires_at !== undefined && body.expires_at !== null) {
        if (typeof body.expires_at !== 'string' || !body.expires_at.trim()) {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'expires_at must be a valid ISO-8601 timestamp' },
          });
        }
        const parsedMs = new Date(body.expires_at).getTime();
        if (Number.isNaN(parsedMs)) {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: 'expires_at must be a valid ISO-8601 timestamp' },
          });
        }
        normalizedExpiresAt = new Date(parsedMs).toISOString();
      }

      const created = db.createApiKey({
        tenant_id: request.auth!.tenantId,
        name: body.name.trim(),
        role,
        expires_at: normalizedExpiresAt,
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
      const trimmedUrl =
        typeof body.webhook_url === 'string' && body.webhook_url.trim().length > 0
          ? body.webhook_url.trim()
          : null;

      if (trimmedUrl !== null) {
        const check = await validateOutboundWebhookUrl(trimmedUrl, { resolveDns: true });
        if (!check.ok) {
          return reply.status(400).send({
            error: { code: 'INVALID_REQUEST', message: check.reason ?? 'Invalid webhook_url' },
          });
        }
      }
      db.updateTenantWebhook(request.auth!.tenantId, trimmedUrl);
      return { webhook_url: trimmedUrl };
    }
  );

  app.post(
    '/v1/tenant/webhook/rotate-secret',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const secret = db.rotateTenantWebhookSecret(request.auth!.tenantId);
      if (!secret) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Tenant not found' } });
      }
      return { webhook_secret: secret };
    }
  );

  app.get('/v1/tenant/webhook/deliveries', async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const rawLimit = q['limit'];
    let limit = 25;
    if (rawLimit !== undefined && rawLimit !== '') {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed) || parsed < 1) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: 'limit must be a positive integer' },
        });
      }
      limit = parsed;
    }
    return { items: db.listOutboundWebhookDeliveries(request.auth!.tenantId, limit) };
  });

  app.post('/v1/admin/tenants', async (request, reply) => {
    const expectedBootstrap = (process.env['PINGU_BOOTSTRAP_TOKEN'] ?? '').trim();
    const provided =
      typeof request.headers['x-bootstrap-token'] === 'string'
        ? request.headers['x-bootstrap-token'].trim()
        : '';

    if (
      expectedBootstrap.length < 16 ||
      !provided ||
      !timingSafeEqualStrings(provided, expectedBootstrap)
    ) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: 'Tenant bootstrap provisioning is disabled or X-Bootstrap-Token is invalid',
        },
      });
    }

    const body = (request.body ?? {}) as { name?: string; role?: ApiKeyRole };
    if (!body.name?.trim()) {
      return reply.status(400).send({
        error: { code: 'INVALID_REQUEST', message: 'name is required' },
      });
    }

    const role: ApiKeyRole =
      body.role === 'ADMIN' || body.role === 'DEVELOPER' || body.role === 'VIEWER'
        ? body.role
        : 'ADMIN';
    const created = db.createTenantWithKey({ name: body.name.trim(), role });
    return reply.status(201).send(created);
  });
}
