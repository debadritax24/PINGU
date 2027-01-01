import type { FastifyInstance } from 'fastify';
import { CHANNEL_ADAPTERS } from '../../adapters/channelAdapters.ts';
import type { PinguDatabase } from '../../db/database.ts';
import type { ProviderCircuitBreaker } from '../../engine/circuitBreaker.ts';
import type { NotificationOrchestrator } from '../../engine/orchestrator.ts';
import { resolveInboundProvider } from '../../security/webhookAuth.ts';
import type { Channel, RecipientInfo, SimulationMode } from '../../shared/types.ts';
import { requireRole } from '../middleware/auth.ts';

const ALLOWED_SIMULATION_MODES = new Set<SimulationMode>([
  'NORMAL',
  'TRANSIENT_ERROR',
  'PROVIDER_OUTAGE',
  'PERMANENT_ERROR',
  'ASYNC_TIMEOUT',
  'UNCERTAIN_TIMEOUT',
]);

const ALLOWED_CREDENTIAL_KEYS: Record<Channel, ReadonlySet<string>> = {
  email: new Set(['api_key', 'from_email']),
  sms: new Set(['account_sid', 'auth_token', 'from_number']),
  whatsapp: new Set(['access_token', 'phone_number_id', 'account_sid', 'auth_token', 'from_number']),
};

const MAX_CREDENTIAL_VALUE_LENGTH = 4096;

export function registerProviderAndSimulatorRoutes(
  app: FastifyInstance,
  db: PinguDatabase,
  breaker: ProviderCircuitBreaker,
  orchestrator: NotificationOrchestrator
): void {
  // 6. Provider Configs, Health & Failure Simulation API
  app.get('/v1/providers', async (request) => {
    return { items: db.listProviders(request.auth!.tenantId) };
  });

  app.post(
    '/v1/providers',
    { preHandler: requireRole(['ADMIN']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as { channel?: Channel; provider_name?: string };
      if (
        (body.channel !== 'email' && body.channel !== 'sms' && body.channel !== 'whatsapp') ||
        !body.provider_name?.trim()
      ) {
        return reply.status(400).send({
          error: {
            code: 'INVALID_REQUEST',
            message: 'Valid channel (email|sms|whatsapp) and provider_name are required',
          },
        });
      }
      const created = db.createProviderConfig({
        tenant_id: request.auth!.tenantId,
        channel: body.channel,
        provider_name: body.provider_name.trim(),
      });
      return reply.status(201).send(created);
    }
  );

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
      const mode = (body.mode ?? 'NORMAL') as SimulationMode;
      if (!ALLOWED_SIMULATION_MODES.has(mode)) {
        return reply.status(400).send({
          error: {
            code: 'INVALID_REQUEST',
            message: `Unsupported simulation mode "${String(mode)}"`,
          },
        });
      }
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
      const allowedKeys = ALLOWED_CREDENTIAL_KEYS[match.channel];
      const sanitized: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.credentials)) {
        const key = k.trim();
        if (!allowedKeys.has(key)) {
          return reply.status(400).send({
            error: {
              code: 'VALIDATION_ERROR',
              message: `Unsupported credential field "${key}" for channel "${match.channel}"`,
            },
          });
        }
        if (typeof v === 'string' && v.trim().length > 0) {
          const trimmed = v.trim();
          if (trimmed.length > MAX_CREDENTIAL_VALUE_LENGTH) {
            return reply.status(400).send({
              error: {
                code: 'VALIDATION_ERROR',
                message: `Credential field "${key}" exceeds maximum length`,
              },
            });
          }
          sanitized[key] = trimmed;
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

  // Authenticated webhook simulation endpoint for dashboard operators in MOCK mode
  app.post(
    '/v1/simulator/webhook',
    { preHandler: requireRole(['ADMIN', 'DEVELOPER']) },
    async (request, reply) => {
      const body = (request.body ?? {}) as Record<string, unknown> & { provider?: string };
      const provider = String(body.provider ?? '').trim();
      const resolved = resolveInboundProvider(provider);
      if (!resolved) {
        return reply.status(400).send({
          error: { code: 'INVALID_REQUEST', message: `Unsupported provider "${provider}"` },
        });
      }
      if (CHANNEL_ADAPTERS[resolved.channel].getMode() === 'REAL') {
        return reply.status(409).send({
          error: {
            code: 'SIMULATION_BLOCKED_IN_REAL_MODE',
            message: `Cannot simulate webhooks for ${resolved.channel} in REAL mode`,
          },
        });
      }
      const msgId = String(body['provider_msg_id'] ?? '').trim();
      if (msgId) {
        const att = db.getAttemptByProviderMsgId(msgId);
        if (att) {
          const job = db.getJob(att.job_id);
          if (!job || job.tenant_id !== request.auth!.tenantId) {
            return reply.status(404).send({
              error: { code: 'NOT_FOUND', message: 'Notification attempt not found' },
            });
          }
        }
      }
      return orchestrator.handleInboundWebhook(provider, body);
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

      const tenantDefaultTemplateId =
        db.listTemplates(tenantId).find((t) => t.slug === 'appointment_reminder')?.id ?? null;

      const { job } = await orchestrator.scheduleNotification({
        tenant_id: tenantId,
        policy_id: chosenPolicy.id,
        template_id: messageOverride ? null : tenantDefaultTemplateId,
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
          template_id: tenantDefaultTemplateId,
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
}
