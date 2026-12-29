import type { FastifyInstance } from 'fastify';
import type { NotificationOrchestrator } from '../../engine/orchestrator.ts';
import {
  resolveInboundProvider,
  timingSafeEqualStrings,
  verifyInboundWebhookSignature,
} from '../../security/webhookAuth.ts';

export function registerWebhookRoutes(
  app: FastifyInstance,
  orchestrator: NotificationOrchestrator
): void {
  // 8. Inbound Provider Webhook Ingestor (provider-specific signature + replay verified)
  app.get('/v1/webhooks/inbound/:provider', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    const resolved = resolveInboundProvider(provider);
    if (!resolved || resolved.canonical !== 'meta_wa') {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Webhook verification challenge failed' },
      });
    }

    const q = request.query as Record<string, string | undefined>;
    const mode = q['hub.mode'];
    const token = q['hub.verify_token'];
    const challenge = q['hub.challenge'];
    const expectedToken = (process.env['META_WA_VERIFY_TOKEN'] ?? '').trim();

    if (
      mode === 'subscribe' &&
      challenge &&
      expectedToken.length > 0 &&
      typeof token === 'string' &&
      timingSafeEqualStrings(token, expectedToken)
    ) {
      return reply.type('text/plain').send(challenge);
    }
    return reply.status(403).send({
      error: { code: 'FORBIDDEN', message: 'Webhook verification challenge failed' },
    });
  });

  app.post('/v1/webhooks/inbound/:provider', async (request, reply) => {
    const { provider } = request.params as { provider: string };
    if (!resolveInboundProvider(provider)) {
      return reply.status(400).send({
        error: {
          code: 'INVALID_REQUEST',
          message: `Unsupported webhook provider "${provider}"`,
        },
      });
    }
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
}
