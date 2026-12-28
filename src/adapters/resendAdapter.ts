import crypto from 'node:crypto';
import type {
  AdapterSendOutcome,
  ChannelAdapter,
  NormalizedWebhookReceipt,
  RenderedChannelMessage,
} from './channelAdapters.ts';
import { getProviderTimeoutMs, getResendConfig } from './providerConfig.ts';
import type {
  NotificationPayload,
  NotificationTemplate,
  ProviderMode,
  RecipientInfo,
  SimulationMode,
} from '../types.ts';

export type FetchLike = typeof globalThis.fetch;

export class ResendEmailAdapter implements ChannelAdapter {
  public readonly channel = 'email' as const;
  private readonly mockAdapter: ChannelAdapter;
  private readonly fetchFn: FetchLike;

  constructor(mockAdapter: ChannelAdapter, fetchFn: FetchLike = globalThis.fetch) {
    this.mockAdapter = mockAdapter;
    this.fetchFn = fetchFn;
  }

  public getMode(): ProviderMode {
    return getResendConfig().mode;
  }

  public getContact(recipient: RecipientInfo): string | undefined {
    return this.mockAdapter.getContact(recipient);
  }

  public validateContact(contact: string): { valid: boolean; reason?: string } {
    return this.mockAdapter.validateContact(contact);
  }

  public renderPayload(
    recipient: RecipientInfo,
    payload: NotificationPayload,
    template?: NotificationTemplate
  ): RenderedChannelMessage {
    return this.mockAdapter.renderPayload(recipient, payload, template);
  }

  public async send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number,
    idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome> {
    const envCfg = getResendConfig();
    const cfg = {
      ...envCfg,
      apiKey: credentialOverrides?.['api_key'] || envCfg.apiKey,
      fromEmail: credentialOverrides?.['from_email'] || envCfg.fromEmail,
    };

    if (cfg.mode === 'DISABLED') {
      return {
        outcome: 'ERROR',
        errorClass: 'PROVIDER_OUTAGE',
        errorCode: 'PROVIDER_DISABLED',
        errorMessage: 'Email provider (Resend) is disabled',
        latencyMs: 0,
      };
    }

    if (cfg.mode === 'MOCK') {
      return this.mockAdapter.send(message, simulationMode, attemptNumber);
    }

    // REAL mode — never silently fall back to MOCK
    if (!cfg.apiKey || !cfg.fromEmail) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: 'PROVIDER_MISCONFIGURED',
        errorMessage: 'RESEND_API_KEY and RESEND_FROM_EMAIL must be configured for REAL mode',
        latencyMs: 0,
      };
    }

    const start = Date.now();
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json',
      };
      if (idempotencyKey) {
        headers['Idempotency-Key'] = idempotencyKey;
      }

      const res = await this.fetchFn('https://api.resend.com/emails', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: cfg.fromEmail,
          to: [message.to],
          subject: message.subject ?? 'Notification from PINGU',
          text: message.body,
          html: message.html ?? `<p>${escapeHtml(message.body).replace(/\n/g, '<br/>')}</p>`,
        }),
        signal: AbortSignal.timeout(getProviderTimeoutMs()),
      });

      const latencyMs = Date.now() - start;
      const bodyText = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {};
      } catch {
        parsed = { message: bodyText };
      }

      if (res.ok && typeof parsed['id'] === 'string') {
        return {
          outcome: 'ACCEPTED_ASYNC',
          providerMsgId: parsed['id'],
          latencyMs,
        };
      }

      return this.classifyHttpError(res.status, parsed, latencyMs);
    } catch (err) {
      const latencyMs = Date.now() - start;
      const name = err instanceof Error ? err.name : '';
      const msg = err instanceof Error ? err.message : String(err);

      if (name === 'TimeoutError' || name === 'AbortError' || msg.toLowerCase().includes('timeout')) {
        return {
          outcome: 'ERROR',
          errorClass: 'UNKNOWN',
          errorCode: 'RESEND_TIMEOUT_UNCERTAIN',
          errorMessage: `Resend request timed out; delivery outcome uncertain: ${msg}`,
          latencyMs,
        };
      }

      return {
        outcome: 'ERROR',
        errorClass: 'TRANSIENT',
        errorCode: 'RESEND_NETWORK_ERROR',
        errorMessage: `Resend network error: ${msg}`,
        latencyMs,
      };
    }
  }

  private classifyHttpError(
    status: number,
    parsed: Record<string, unknown>,
    latencyMs: number
  ): AdapterSendOutcome {
    const errMsg = String(parsed['message'] ?? parsed['name'] ?? `HTTP ${status}`);
    const errName = String(parsed['name'] ?? `HTTP_${status}`);

    if (status === 401 || status === 403) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: errName.toUpperCase(),
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 429) {
      return {
        outcome: 'ERROR',
        errorClass: 'RATE_LIMITED',
        errorCode: 'RESEND_RATE_LIMITED',
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 400 || status === 422) {
      const lower = errMsg.toLowerCase();
      const isRecipient =
        lower.includes('recipient') ||
        lower.includes('to') ||
        lower.includes('email') ||
        lower.includes('suppression') ||
        lower.includes('bounce');
      return {
        outcome: 'ERROR',
        errorClass: isRecipient ? 'PERMANENT_RECIPIENT' : 'INVALID_REQUEST',
        errorCode: errName.toUpperCase(),
        errorMessage: errMsg,
        latencyMs,
      };
    }

    return {
      outcome: 'ERROR',
      errorClass: 'TRANSIENT',
      errorCode: `RESEND_HTTP_${status}`,
      errorMessage: errMsg,
      latencyMs,
    };
  }

  public async getStatus(
    providerMsgId: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<'delivered' | 'failed' | 'pending' | 'unknown'> {
    const envCfg = getResendConfig();
    const apiKey = credentialOverrides?.['api_key'] || envCfg.apiKey;
    if (envCfg.mode !== 'REAL' || !apiKey || !providerMsgId) {
      return 'unknown';
    }
    try {
      const res = await this.fetchFn(`https://api.resend.com/emails/${encodeURIComponent(providerMsgId)}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(getProviderTimeoutMs()),
      });
      if (!res.ok) return 'unknown';
      const data = (await res.json()) as Record<string, unknown>;
      const lastEvent = String(data['last_event'] ?? '').toLowerCase();
      if (lastEvent === 'delivered') return 'delivered';
      if (lastEvent === 'bounced' || lastEvent === 'complained' || lastEvent === 'failed') {
        return 'failed';
      }
      return 'pending';
    } catch {
      return 'unknown';
    }
  }

  public parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt {
    // Support Resend native Svix webhook format
    if (typeof body['type'] === 'string' && body['data'] && typeof body['data'] === 'object') {
      const eventType = body['type'].toLowerCase();
      const data = body['data'] as Record<string, unknown>;
      const emailId = String(data['email_id'] ?? '');
      if (!emailId) {
        throw new Error('Resend webhook missing data.email_id');
      }

      if (eventType === 'email.delivered') {
        return { providerMsgId: emailId, status: 'delivered' };
      }
      if (eventType === 'email.bounced' || eventType === 'email.complained') {
        return {
          providerMsgId: emailId,
          status: 'failed',
          errorClass: 'PERMANENT_RECIPIENT',
          errorCode: eventType.toUpperCase(),
          errorMessage: `Resend reported ${eventType}`,
        };
      }
      if (eventType === 'email.failed') {
        return {
          providerMsgId: emailId,
          status: 'failed',
          errorClass: 'TRANSIENT',
          errorCode: 'EMAIL_FAILED',
          errorMessage: 'Resend reported email.failed',
        };
      }
      // email.sent / email.delivery_delayed -> not terminal delivered yet; treat as non-terminal or failed?
      // Map email.delivery_delayed as transient failure only if needed; default throw/ignore?
      // Better: return failed transient for delivery_delayed? Actually Resend retries delivery_delayed internally.
      return {
        providerMsgId: emailId,
        status: eventType === 'email.opened' || eventType === 'email.clicked' ? 'delivered' : 'failed',
        errorClass: 'TRANSIENT',
        errorCode: eventType.toUpperCase(),
        errorMessage: `Resend event ${eventType}`,
      };
    }

    // Fallback to PINGU normalized webhook format
    return this.mockAdapter.parseWebhook(body);
  }
}

export function verifyResendSvixSignature(
  headers: Record<string, string | string[] | undefined>,
  rawBody: string,
  secret: string
): { ok: boolean; reason?: string } {
  const svixId = String(headers['svix-id'] ?? '').trim();
  const svixTs = String(headers['svix-timestamp'] ?? '').trim();
  const svixSig = String(headers['svix-signature'] ?? '').trim();

  if (!svixId || !svixTs || !svixSig) {
    return { ok: false, reason: 'Missing svix-id, svix-timestamp, or svix-signature header' };
  }

  const tsNum = Number(svixTs);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) {
    return { ok: false, reason: 'Resend webhook timestamp outside 300s window' };
  }

  const secretKey = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  const keyBytes = Buffer.from(secretKey, 'base64');
  const signedContent = `${svixId}.${svixTs}.${rawBody}`;
  const expectedBase64 = crypto.createHmac('sha256', keyBytes).update(signedContent).digest('base64');

  const candidates = svixSig.split(' ').map((part) => {
    const idx = part.indexOf(',');
    return idx >= 0 ? part.slice(idx + 1) : part;
  });

  const expectedBuf = Buffer.from(expectedBase64, 'utf8');
  for (const cand of candidates) {
    const candBuf = Buffer.from(cand, 'utf8');
    if (candBuf.length === expectedBuf.length && crypto.timingSafeEqual(expectedBuf, candBuf)) {
      return { ok: true };
    }
  }

  return { ok: false, reason: 'Invalid Resend Svix webhook signature' };
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
