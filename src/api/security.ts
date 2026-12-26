import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getMetaWhatsAppConfig, getResendConfig, getTwilioConfig } from '../adapters/providerConfig.ts';
import { verifyResendSvixSignature } from '../adapters/resendAdapter.ts';
import { verifyTwilioSignature } from '../adapters/twilioAdapter.ts';
import type { PinguDatabase } from '../db/database.ts';
import type { ApiKeyRole, AuthContext } from '../types.ts';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthContext;
    rawBody?: string;
  }
}

export class TenantRateLimiter {
  private readonly windows = new Map<string, number[]>();
  private readonly maxRequests: number;
  private readonly windowMs: number;

  constructor(maxRequests: number = 120, windowMs: number = 60_000) {
    this.maxRequests = maxRequests;
    this.windowMs = windowMs;
  }

  public check(key: string, nowMs: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs;
    const timestamps = (this.windows.get(key) ?? []).filter((ts) => ts > cutoff);

    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      this.windows.set(key, timestamps);
      return { allowed: false, retryAfterSec };
    }

    timestamps.push(nowMs);
    this.windows.set(key, timestamps);
    return { allowed: true, retryAfterSec: 0 };
  }
}

export function extractApiKey(request: FastifyRequest): string | null {
  const authHeader = request.headers['authorization'];
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xApiKey = request.headers['x-api-key'];
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return xApiKey.trim();
  }
  return null;
}

export function requireAuth(db: PinguDatabase, rateLimiter: TenantRateLimiter) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const url = request.url.split('?')[0] ?? '';
    if (!url.startsWith('/v1/') || url.startsWith('/v1/webhooks/inbound/')) {
      return;
    }

    const token = extractApiKey(request);
    if (!token) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Missing Bearer API key in Authorization header',
        },
      });
    }

    const verified = db.verifyApiKey(token);
    if (!verified) {
      return reply.status(401).send({
        error: {
          code: 'UNAUTHORIZED',
          message: 'Invalid, revoked, or expired API key',
        },
      });
    }

    const limit = rateLimiter.check(verified.tenantId);
    if (!limit.allowed) {
      void reply.header('Retry-After', String(limit.retryAfterSec));
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded. Retry after ${limit.retryAfterSec}s.`,
        },
      });
    }

    request.auth = verified;
  };
}

export function requireRole(allowed: ApiKeyRole[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.auth || !allowed.includes(request.auth.role)) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN',
          message: `Requires one of roles: ${allowed.join(', ')}`,
        },
      });
    }
  };
}

export function verifyInboundWebhookSignature(
  request: FastifyRequest,
  provider: string,
  rawBody: string,
  secretOverride?: string | null
): { ok: boolean; reason?: string } {
  const lowerProv = provider.toLowerCase();

  // Provider-specific verification: Resend (Svix HMAC-SHA256)
  if (lowerProv === 'resend' || lowerProv === 'aws_ses' || request.headers['svix-signature']) {
    const resendSecret = secretOverride ?? getResendConfig().webhookSecret;
    if (resendSecret && request.headers['svix-signature']) {
      return verifyResendSvixSignature(
        request.headers as Record<string, string | string[] | undefined>,
        rawBody,
        resendSecret
      );
    }
    if (resendSecret && !request.headers['x-pingu-webhook-signature']) {
      return { ok: false, reason: 'Missing svix-signature header for Resend webhook' };
    }
  }

  // Provider-specific verification: Twilio (X-Twilio-Signature HMAC-SHA1)
  if (lowerProv === 'twilio' || request.headers['x-twilio-signature']) {
    const twilioToken = secretOverride ?? getTwilioConfig().authToken;
    const twilioSig = request.headers['x-twilio-signature'];
    if (twilioToken && typeof twilioSig === 'string') {
      const proto = (request.headers['x-forwarded-proto'] as string | undefined) ?? 'https';
      const host = (request.headers['host'] as string | undefined) ?? 'localhost';
      const fullUrl = `${proto}://${host}${request.url}`;
      return verifyTwilioSignature(
        fullUrl,
        (request.body ?? {}) as Record<string, unknown>,
        twilioToken,
        twilioSig
      );
    }
    if (twilioToken && !request.headers['x-pingu-webhook-signature']) {
      return { ok: false, reason: 'Missing X-Twilio-Signature header' };
    }
  }

  const sigHeader =
    (request.headers['x-pingu-webhook-signature'] as string | undefined) ??
    (request.headers['x-hub-signature-256'] as string | undefined);

  const envKey = `PINGU_WEBHOOK_SECRET_${provider.toUpperCase()}`;
  const metaSecret =
    lowerProv === 'meta_wa' || lowerProv === 'whatsapp'
      ? getMetaWhatsAppConfig().appSecret || undefined
      : undefined;
  const secret =
    secretOverride ?? metaSecret ?? process.env[envKey] ?? process.env['PINGU_WEBHOOK_SECRET'];

  // If neither secret nor signature header is configured, allow local simulated webhooks
  // unless PINGU_STRICT_WEBHOOK_SIG=true.
  if (!secret && !sigHeader) {
    if (process.env['PINGU_STRICT_WEBHOOK_SIG'] === 'true') {
      return { ok: false, reason: 'Webhook signature required in strict mode' };
    }
    return { ok: true };
  }

  if (!sigHeader) {
    return { ok: false, reason: 'Missing webhook signature header' };
  }

  const activeSecret = secret ?? 'pingu_whsec_demo';

  // Optional replay timestamp check (±300s)
  const tsHeader = request.headers['x-pingu-timestamp'];
  if (typeof tsHeader === 'string' && tsHeader.trim()) {
    const tsSec = Number(tsHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
      return { ok: false, reason: 'Webhook timestamp outside 300s replay window' };
    }
  }

  const expectedHex = crypto
    .createHmac('sha256', activeSecret)
    .update(rawBody)
    .digest('hex');

  const normalizedSig = sigHeader.startsWith('sha256=')
    ? sigHeader.slice(7)
    : sigHeader.startsWith('v1=')
      ? sigHeader.slice(3)
      : sigHeader;

  const expectedBuf = Buffer.from(expectedHex, 'utf8');
  const providedBuf = Buffer.from(normalizedSig, 'utf8');

  if (expectedBuf.length !== providedBuf.length) {
    return { ok: false, reason: 'Invalid webhook signature' };
  }

  if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'Invalid webhook signature' };
  }

  return { ok: true };
}
