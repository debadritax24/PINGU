import type { FastifyInstance } from 'fastify';
import type { PinguDatabase } from '../../db/database.ts';
import { validateOutboundWebhookUrl } from '../../security/ssrf.ts';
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
}
