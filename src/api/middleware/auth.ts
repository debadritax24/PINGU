import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PinguDatabase } from '../../db/database.ts';
import type { ApiKeyRole, AuthContext } from '../../shared/types.ts';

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
    if (this.windows.size > 500) {
      for (const [k, list] of this.windows.entries()) {
        const recent = list.filter((ts) => ts > cutoff);
        if (recent.length === 0) {
          this.windows.delete(k);
        } else {
          this.windows.set(k, recent);
        }
      }
    }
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
    if (
      !url.startsWith('/v1/') ||
      url.startsWith('/v1/webhooks/inbound/') ||
      url === '/v1/admin/tenants'
    ) {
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
