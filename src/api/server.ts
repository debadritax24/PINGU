import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { PinguDatabase } from '../db/database.ts';
import { ProviderCircuitBreaker } from '../engine/circuitBreaker.ts';
import { NotificationOrchestrator, type OrchestratorOptions } from '../engine/orchestrator.ts';
import { registerAuthRoutes } from './routes/authRoutes.ts';
import { registerNotificationRoutes } from './routes/notificationsRoutes.ts';
import { registerProviderAndSimulatorRoutes } from './routes/providersRoutes.ts';
import { registerWebhookRoutes } from './routes/webhooksRoutes.ts';
import { extractApiKey, requireAuth, TenantRateLimiter } from './middleware/auth.ts';
import { timingSafeEqualStrings } from '../security/webhookAuth.ts';

export interface BuildServerOptions {
  dbPath?: string;
  pollIntervalMs?: number;
  timeScaleMs?: number;
  startScheduler?: boolean;
  rateLimitMax?: number;
  corsOrigins?: string[] | false;
  logger?: boolean | { level?: string };
  trustProxy?: boolean;
  outboundFetch?: typeof globalThis.fetch;
  outboundWebhookTimeoutMs?: number;
  onOutboundEvent?: OrchestratorOptions['onOutboundEvent'];
}

export interface PinguAppContext {
  app: FastifyInstance;
  db: PinguDatabase;
  breaker: ProviderCircuitBreaker;
  orchestrator: NotificationOrchestrator;
}

const MAX_REQUEST_BODY_BYTES = 256 * 1024;

function resolveCorsOrigins(override?: string[] | false): string[] | string | false {
  if (override !== undefined) return override;
  const raw = (process.env['PINGU_CORS_ORIGINS'] ?? '').trim();
  if (raw) {
    const list = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (list.length === 0) return false;
    return list.includes('*') ? '*' : list;
  }
  if (process.env['NODE_ENV'] === 'production') {
    return false;
  }
  return ['http://localhost:5173', 'http://127.0.0.1:5173'];
}

function escapePromLabel(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

export async function buildPinguServer(options: BuildServerOptions = {}): Promise<PinguAppContext> {
  const db = new PinguDatabase(options.dbPath ?? path.resolve(process.cwd(), 'data', 'pingu.db'));
  const breaker = new ProviderCircuitBreaker({ db });
  const orchestrator = new NotificationOrchestrator(db, breaker, {
    pollIntervalMs: options.pollIntervalMs ?? 1000,
    timeScaleMs: options.timeScaleMs ?? 1000,
    onOutboundEvent: options.onOutboundEvent,
    outboundFetch: options.outboundFetch,
    outboundWebhookTimeoutMs: options.outboundWebhookTimeoutMs,
  });

  const rateLimiter = new TenantRateLimiter(
    options.rateLimitMax ?? Number(process.env['PINGU_RATE_LIMIT_MAX'] ?? 600),
    60_000
  );

  const loggerConfig =
    options.logger === true
      ? {
          level: process.env['PINGU_LOG_LEVEL'] ?? 'info',
          redact: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers["x-bootstrap-token"]'],
        }
      : options.logger && typeof options.logger === 'object'
        ? {
            level: options.logger.level ?? 'info',
            redact: ['req.headers.authorization', 'req.headers["x-api-key"]', 'req.headers["x-bootstrap-token"]'],
          }
        : false;

  const app = Fastify({
    logger: loggerConfig,
    trustProxy: options.trustProxy ?? process.env['PINGU_TRUST_PROXY'] === 'true',
    bodyLimit: MAX_REQUEST_BODY_BYTES, // 256 KB request size limit
  });
  await app.register(cors, { origin: resolveCorsOrigins(options.corsOrigins) });

  // Preserve raw body for webhook signature verification (Svix, Twilio, Meta)
  // while enforcing MAX_REQUEST_BODY_BYTES before buffering into memory.
  app.addHook('preParsing', async (request, _reply, payload) => {
    const pathOnly = request.url.split('?')[0] ?? '';
    if (!pathOnly.startsWith('/v1/webhooks/inbound/')) {
      return payload;
    }

    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
      const err = new Error('Request body is too large') as Error & {
        statusCode?: number;
        code?: string;
      };
      err.statusCode = 413;
      err.code = 'FST_ERR_CTP_BODY_TOO_LARGE';
      throw err;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of payload) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_REQUEST_BODY_BYTES) {
        const err = new Error('Request body is too large') as Error & {
          statusCode?: number;
          code?: string;
        };
        err.statusCode = 413;
        err.code = 'FST_ERR_CTP_BODY_TOO_LARGE';
        throw err;
      }
      chunks.push(buf);
    }
    const rawBuffer = Buffer.concat(chunks);
    request.rawBody = rawBuffer.toString('utf8');
    return Readable.from(rawBuffer);
  });

  // Support application/x-www-form-urlencoded for Twilio status callbacks
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    const params = new URLSearchParams(body as string);
    const obj: Record<string, string> = Object.create(null);
    for (const [k, v] of params.entries()) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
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
      if (
        request.url.startsWith('/v1/') ||
        request.url.startsWith('/health') ||
        request.url.startsWith('/ready') ||
        request.url.startsWith('/metrics')
      ) {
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

  app.get('/metrics', async (request, reply) => {
    const metricsToken = (process.env['PINGU_METRICS_TOKEN'] ?? '').trim();
    if (metricsToken) {
      const provided = extractApiKey(request);
      if (!provided || !timingSafeEqualStrings(provided, metricsToken)) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Invalid metrics Bearer token' },
        });
      }
    }

    const snap = db.getGlobalMetricsSnapshot();
    const health = breaker.getHealthStatuses(snap.allProviders);
    const lines: string[] = [
      '# HELP pingu_process_uptime_seconds Process uptime in seconds',
      '# TYPE pingu_process_uptime_seconds gauge',
      `pingu_process_uptime_seconds ${Math.floor(process.uptime())}`,
      '# HELP pingu_jobs_total Total notification jobs by status',
      '# TYPE pingu_jobs_total gauge',
    ];
    for (const row of snap.jobsByStatus) {
      lines.push(`pingu_jobs_total{status="${escapePromLabel(String(row.status))}"} ${row.count}`);
    }
    lines.push(
      '# HELP pingu_delivery_attempts_total Total delivery attempts by channel and status',
      '# TYPE pingu_delivery_attempts_total counter'
    );
    for (const row of snap.attemptsByChannelStatus) {
      lines.push(
        `pingu_delivery_attempts_total{channel="${escapePromLabel(String(row.channel))}",status="${escapePromLabel(String(row.status))}"} ${row.count}`
      );
    }
    lines.push(
      '# HELP pingu_provider_circuit_state Provider circuit breaker state (0=CLOSED, 1=HALF_OPEN, 2=OPEN)',
      '# TYPE pingu_provider_circuit_state gauge'
    );
    for (const p of health) {
      const val = p.circuit_state === 'OPEN' ? 2 : p.circuit_state === 'HALF_OPEN' ? 1 : 0;
      lines.push(
        `pingu_provider_circuit_state{provider_config_id="${escapePromLabel(p.provider_config_id)}",provider_name="${escapePromLabel(p.provider_name)}",channel="${escapePromLabel(p.channel)}"} ${val}`
      );
    }
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(`${lines.join('\n')}\n`);
  });

  registerAuthRoutes(app, db);
  registerNotificationRoutes(app, db, orchestrator);
  registerProviderAndSimulatorRoutes(app, db, breaker, orchestrator);
  registerWebhookRoutes(app, orchestrator);

  if (options.startScheduler !== false) {
    orchestrator.start();
  }

  app.addHook('onClose', async () => {
    await orchestrator.stop();
    db.close();
  });

  return { app, db, breaker, orchestrator };
}
