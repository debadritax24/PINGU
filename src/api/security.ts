import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getMetaWhatsAppConfig, getResendConfig, getTwilioConfig } from '../adapters/providerConfig.ts';
import { verifyResendSvixSignature } from '../adapters/resendAdapter.ts';
import { verifyTwilioSignature } from '../adapters/twilioAdapter.ts';
import type { PinguDatabase } from '../db/database.ts';
import type { ApiKeyRole, AuthContext, Channel } from '../types.ts';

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

export type CanonicalInboundProvider = 'resend' | 'twilio' | 'meta_wa';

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
  if (lower === 'meta_wa' || lower === 'whatsapp') {
    return { canonical: 'meta_wa', channel: 'whatsapp' };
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

  // If no secret is configured, never fall back to a hardcoded demo secret.
  // Allow unsigned simulated payloads only in non-strict dev/test mode.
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

  if (resolved.canonical === 'twilio') {
    const twilioCfg = getTwilioConfig();
    const twilioToken = secretOverride ?? (twilioCfg.authToken || undefined);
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
    if (twilioCfg.mode === 'REAL') {
      return { ok: false, reason: 'TWILIO_AUTH_TOKEN must be configured in REAL mode' };
    }
    return verifyGenericPinguHmac(request, rawBody, [lowerProv, 'twilio'], isStrict);
  }

  // resolved.canonical === 'meta_wa'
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

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Groups(ip: string): number[] | null {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octs = tok.split('.').map(Number);
        if (octs.length !== 4 || octs.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((octs[0]! << 8) | octs[1]!, (octs[2]! << 8) | octs[3]!);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0]!);
  const right = parsePart(halves[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '');
  if (ip.includes('%')) return true;

  const ipVer = net.isIP(ip);
  if (ipVer === 4) {
    const octets = ip.split('.').map(Number) as [number, number, number, number];
    return isPrivateOrReservedIpv4(octets);
  }
  if (ipVer === 6) {
    const g = expandIpv6Groups(ip);
    if (!g) return true;
    const isZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    // Unspecified ::, loopback ::1, IPv4-compatible ::/96
    if (isZeroPrefix && g[5] === 0) return true;
    // IPv4-mapped ::ffff:0:0/96
    if (isZeroPrefix && g[5] === 0xffff) {
      const octets: [number, number, number, number] = [
        (g[6]! >> 8) & 0xff,
        g[6]! & 0xff,
        (g[7]! >> 8) & 0xff,
        g[7]! & 0xff,
      ];
      return isPrivateOrReservedIpv4(octets);
    }
    // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
        const octets: [number, number, number, number] = [
          (g[6]! >> 8) & 0xff,
          g[6]! & 0xff,
          (g[7]! >> 8) & 0xff,
          g[7]! & 0xff,
        ];
        return isPrivateOrReservedIpv4(octets);
      }
      if (g[2] === 1) return true;
    }
    // Discard 100::/64
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // Teredo 2001::/32 & Documentation 2001:db8::/32 & Benchmarking 2001:2::/48
    if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0x0002 || g[1] === 0x0db8)) return true;
    // Unique local fc00::/7
    if ((g[0]! & 0xfe00) === 0xfc00) return true;
    // Link-local fe80::/10
    if ((g[0]! & 0xffc0) === 0xfe80) return true;
    // Multicast ff00::/8
    if ((g[0]! & 0xff00) === 0xff00) return true;
    return false;
  }

  return true;
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'host.docker.internal',
  'gateway.docker.internal',
]);

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>;

export async function validateOutboundWebhookUrl(
  rawUrl: string,
  options: { resolveDns?: boolean; lookupFn?: DnsLookupFn } = {}
): Promise<{ ok: boolean; reason?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'webhook_url must be a valid http(s) URL' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'webhook_url must use http or https protocol' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'webhook_url must not contain embedded credentials' };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) {
    return { ok: false, reason: 'webhook_url must include a valid hostname' };
  }

  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return { ok: false, reason: 'webhook_url hostname is not permitted' };
  }

  if (net.isIP(host) !== 0 || host.includes('%')) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, reason: 'webhook_url must not target private or reserved IP ranges' };
    }
    return { ok: true };
  }

  if (options.resolveDns) {
    const lookup = options.lookupFn ?? ((h, opts) => dns.lookup(h, opts));
    try {
      const addresses = await lookup(host, { all: true });
      for (const entry of addresses) {
        if (isPrivateOrReservedIp(entry.address)) {
          return { ok: false, reason: 'webhook_url resolves to a private or reserved IP address' };
        }
      }
    } catch {
      // If DNS cannot resolve in offline/test environments, syntax and host rules still apply;
      // real fetch will fail if unresolvable at runtime.
    }
  }

  return { ok: true };
}
