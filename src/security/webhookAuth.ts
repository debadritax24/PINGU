import crypto from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import {
  getMetaWhatsAppConfig,
  getResendConfig,
  getTwilioConfig,
  getTwilioWhatsAppConfig,
  getWhatsAppProvider,
} from '../adapters/providerConfig.ts';
import { verifyResendSvixSignature } from '../adapters/resendAdapter.ts';
import { verifyTwilioSignature } from '../adapters/twilioAdapter.ts';
import type { Channel } from '../shared/types.ts';

export type CanonicalInboundProvider = 'resend' | 'twilio' | 'twilio_wa' | 'meta_wa';

export function resolveInboundProvider(
  provider: string
): { canonical: CanonicalInboundProvider; channel: Channel } | null {
  const lower = provider.trim().toLowerCase();
  if (lower === 'resend' || lower === 'aws_ses' || lower === 'email') {
    return { canonical: 'resend', channel: 'email' };
  }
  if (lower === 'twilio' || lower === 'sms') {
    return { canonical: 'twilio', channel: 'sms' };
  }
  if (lower === 'twilio_wa' || lower === 'twilio_whatsapp') {
    return { canonical: 'twilio_wa', channel: 'whatsapp' };
  }
  if (lower === 'meta_wa') {
    return { canonical: 'meta_wa', channel: 'whatsapp' };
  }
  if (lower === 'whatsapp') {
    return {
      canonical: getWhatsAppProvider() === 'twilio' ? 'twilio_wa' : 'meta_wa',
      channel: 'whatsapp',
    };
  }
  return null;
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function verifyGenericPinguHmac(
  request: FastifyRequest,
  rawBody: string,
  envSuffixes: string[],
  isStrict: boolean
): { ok: boolean; reason?: string } {
  const sigHeader =
    (request.headers['x-pingu-webhook-signature'] as string | undefined) ??
    (request.headers['x-hub-signature-256'] as string | undefined);

  let secret: string | undefined;
  for (const suffix of envSuffixes) {
    const val = process.env[`PINGU_WEBHOOK_SECRET_${suffix.toUpperCase()}`]?.trim();
    if (val) {
      secret = val;
      break;
    }
  }
  if (!secret) {
    const fallbackEnv = process.env['PINGU_WEBHOOK_SECRET']?.trim();
    if (fallbackEnv) secret = fallbackEnv;
  }

  // Never fall back to a hardcoded secret. Allow unsigned simulated payloads only in non-strict dev/test mode.
  if (!secret) {
    if (sigHeader) {
      return { ok: false, reason: 'Webhook secret is not configured' };
    }
    if (isStrict) {
      return { ok: false, reason: 'Webhook signature required in strict/production mode' };
    }
    return { ok: true };
  }

  if (!sigHeader) {
    return { ok: false, reason: 'Missing webhook signature header' };
  }

  const tsHeader = request.headers['x-pingu-timestamp'];
  if (typeof tsHeader === 'string' && tsHeader.trim()) {
    const tsSec = Number(tsHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
      return { ok: false, reason: 'Webhook timestamp outside 300s replay window' };
    }
  }

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');

  const normalizedSig = sigHeader.startsWith('sha256=')
    ? sigHeader.slice(7)
    : sigHeader.startsWith('v1=')
      ? sigHeader.slice(3)
      : sigHeader;

  if (!timingSafeEqualStrings(expectedHex, normalizedSig)) {
    return { ok: false, reason: 'Invalid webhook signature' };
  }

  return { ok: true };
}

export function verifyInboundWebhookSignature(
  request: FastifyRequest,
  provider: string,
  rawBody: string,
  secretOverride?: string | null
): { ok: boolean; reason?: string } {
  const resolved = resolveInboundProvider(provider);
  if (!resolved) {
    return { ok: false, reason: `Unsupported webhook provider "${provider}"` };
  }

  const isStrict =
    process.env['PINGU_STRICT_WEBHOOK_SIG'] === 'true' ||
    process.env['NODE_ENV'] === 'production';
  const lowerProv = provider.trim().toLowerCase();

  if (resolved.canonical === 'resend') {
    const resendCfg = getResendConfig();
    const resendSecret = secretOverride ?? (resendCfg.webhookSecret || undefined);
    if (resendSecret) {
      return verifyResendSvixSignature(
        request.headers as Record<string, string | string[] | undefined>,
        rawBody,
        resendSecret
      );
    }
    if (resendCfg.mode === 'REAL') {
      return { ok: false, reason: 'RESEND_WEBHOOK_SECRET must be configured in REAL mode' };
    }
    return verifyGenericPinguHmac(request, rawBody, [lowerProv, 'resend'], isStrict);
  }

  if (resolved.canonical === 'twilio' || resolved.canonical === 'twilio_wa') {
    const mode =
      resolved.canonical === 'twilio_wa'
        ? getTwilioWhatsAppConfig().mode
        : getTwilioConfig().mode;
    const twilioToken =
      secretOverride ??
      ((resolved.canonical === 'twilio_wa'
        ? getTwilioWhatsAppConfig().authToken
        : getTwilioConfig().authToken) ||
        undefined);
    if (twilioToken) {
      const twilioSig = request.headers['x-twilio-signature'];
      if (typeof twilioSig !== 'string' || !twilioSig.trim()) {
        return { ok: false, reason: 'Missing X-Twilio-Signature header' };
      }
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
    if (mode === 'REAL') {
      return { ok: false, reason: 'TWILIO_AUTH_TOKEN must be configured in REAL mode' };
    }
    return verifyGenericPinguHmac(
      request,
      rawBody,
      resolved.canonical === 'twilio_wa' ? [lowerProv, 'twilio_wa', 'twilio'] : [lowerProv, 'twilio'],
      isStrict
    );
  }

  const metaCfg = getMetaWhatsAppConfig();
  const metaSecret = secretOverride ?? (metaCfg.appSecret || undefined);
  if (metaSecret) {
    const hubSig = request.headers['x-hub-signature-256'];
    if (typeof hubSig !== 'string' || !hubSig.startsWith('sha256=')) {
      return { ok: false, reason: 'Missing or malformed X-Hub-Signature-256 header' };
    }
    const expectedHex = crypto.createHmac('sha256', metaSecret).update(rawBody).digest('hex');
    if (!timingSafeEqualStrings(expectedHex, hubSig.slice(7))) {
      return { ok: false, reason: 'Invalid X-Hub-Signature-256 signature' };
    }
    return { ok: true };
  }
  if (metaCfg.mode === 'REAL') {
    return { ok: false, reason: 'META_WA_APP_SECRET must be configured in REAL mode' };
  }
  return verifyGenericPinguHmac(request, rawBody, [lowerProv, 'meta_wa'], isStrict);
}
