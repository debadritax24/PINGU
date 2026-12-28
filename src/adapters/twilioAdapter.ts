import crypto from 'node:crypto';
import type {
  AdapterSendOutcome,
  ChannelAdapter,
  NormalizedWebhookReceipt,
  RenderedChannelMessage,
} from './channelAdapters.ts';
import { getProviderTimeoutMs, getTwilioConfig } from './providerConfig.ts';
import type { FetchLike } from './resendAdapter.ts';
import type {
  FailureClass,
  NotificationPayload,
  NotificationTemplate,
  ProviderMode,
  RecipientInfo,
  SimulationMode,
} from '../types.ts';

const TWILIO_PERMANENT_RECIPIENT_CODES = new Set([
  21211, // Invalid 'To' Phone Number
  21408, // Permission to send an SMS has not been enabled for the region
  21610, // Attempt to send to unsubscribed recipient
  21614, // 'To' number is not a valid mobile number
  30003, // Unreachable destination handset
  30004, // Message blocked
  30005, // Unknown destination handset
  30006, // Landline or unreachable carrier
]);

export class TwilioSmsAdapter implements ChannelAdapter {
  public readonly channel = 'sms' as const;
  private readonly mockAdapter: ChannelAdapter;
  private readonly fetchFn: FetchLike;

  constructor(mockAdapter: ChannelAdapter, fetchFn: FetchLike = globalThis.fetch) {
    this.mockAdapter = mockAdapter;
    this.fetchFn = fetchFn;
  }

  public getMode(): ProviderMode {
    return getTwilioConfig().mode;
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
    _idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome> {
    const envCfg = getTwilioConfig();
    const cfg = {
      ...envCfg,
      accountSid: credentialOverrides?.['account_sid'] || envCfg.accountSid,
      authToken: credentialOverrides?.['auth_token'] || envCfg.authToken,
      fromNumber: credentialOverrides?.['from_number'] || envCfg.fromNumber,
    };

    if (cfg.mode === 'DISABLED') {
      return {
        outcome: 'ERROR',
        errorClass: 'PROVIDER_OUTAGE',
        errorCode: 'PROVIDER_DISABLED',
        errorMessage: 'SMS provider (Twilio) is disabled',
        latencyMs: 0,
      };
    }

    if (cfg.mode === 'MOCK') {
      return this.mockAdapter.send(message, simulationMode, attemptNumber);
    }

    // REAL mode — never silently fall back to MOCK
    if (!cfg.accountSid || !cfg.authToken || !cfg.fromNumber) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: 'PROVIDER_MISCONFIGURED',
        errorMessage: 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_FROM_NUMBER are required',
        latencyMs: 0,
      };
    }

    const start = Date.now();
    try {
      const form = new URLSearchParams({
        To: message.to,
        From: cfg.fromNumber,
        Body: message.body,
      });
      const publicUrl = (process.env['PINGU_PUBLIC_URL'] ?? '').trim();
      if (publicUrl) {
        form.set('StatusCallback', `${publicUrl.replace(/\/$/, '')}/v1/webhooks/inbound/twilio`);
      }

      const authHeader = Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64');
      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(cfg.accountSid)}/Messages.json`;

      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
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

      if (res.ok && typeof parsed['sid'] === 'string') {
        return {
          outcome: 'ACCEPTED_ASYNC',
          providerMsgId: parsed['sid'],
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
          errorCode: 'TWILIO_TIMEOUT_UNCERTAIN',
          errorMessage: `Twilio request timed out; delivery outcome uncertain: ${msg}`,
          latencyMs,
        };
      }

      return {
        outcome: 'ERROR',
        errorClass: 'TRANSIENT',
        errorCode: 'TWILIO_NETWORK_ERROR',
        errorMessage: `Twilio network error: ${msg}`,
        latencyMs,
      };
    }
  }

  private classifyHttpError(
    status: number,
    parsed: Record<string, unknown>,
    latencyMs: number
  ): AdapterSendOutcome {
    const codeNum = Number(parsed['code'] ?? 0);
    const errMsg = String(parsed['message'] ?? `Twilio HTTP ${status}`);
    const errCode = codeNum ? `TWILIO_${codeNum}` : `TWILIO_HTTP_${status}`;

    if (status === 401 || status === 403 || codeNum === 20003 || codeNum === 20005) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 429 || codeNum === 20429) {
      return {
        outcome: 'ERROR',
        errorClass: 'RATE_LIMITED',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (
      status === 402 ||
      errMsg.toLowerCase().includes('balance') ||
      errMsg.toLowerCase().includes('funds')
    ) {
      return {
        outcome: 'ERROR',
        errorClass: 'PROVIDER_OUTAGE',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (TWILIO_PERMANENT_RECIPIENT_CODES.has(codeNum)) {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_RECIPIENT',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 400 || status === 404) {
      return {
        outcome: 'ERROR',
        errorClass: 'INVALID_REQUEST',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    return {
      outcome: 'ERROR',
      errorClass: 'TRANSIENT',
      errorCode: errCode,
      errorMessage: errMsg,
      latencyMs,
    };
  }

  public async getStatus(
    providerMsgId: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<'delivered' | 'failed' | 'pending' | 'unknown'> {
    const envCfg = getTwilioConfig();
    const accountSid = credentialOverrides?.['account_sid'] || envCfg.accountSid;
    const authToken = credentialOverrides?.['auth_token'] || envCfg.authToken;
    if (envCfg.mode !== 'REAL' || !accountSid || !authToken || !providerMsgId) {
      return 'unknown';
    }
    try {
      const authHeader = Buffer.from(`${accountSid}:${authToken}`).toString('base64');
      const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages/${encodeURIComponent(providerMsgId)}.json`;
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: { Authorization: `Basic ${authHeader}` },
        signal: AbortSignal.timeout(getProviderTimeoutMs()),
      });
      if (!res.ok) return 'unknown';
      const data = (await res.json()) as Record<string, unknown>;
      const status = String(data['status'] ?? '').toLowerCase();
      if (status === 'delivered') return 'delivered';
      if (status === 'failed' || status === 'undelivered' || status === 'canceled') return 'failed';
      return 'pending';
    } catch {
      return 'unknown';
    }
  }

  public parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt {
    // Support Twilio form-encoded status callback
    if (typeof body['MessageSid'] === 'string' && typeof body['MessageStatus'] === 'string') {
      const sid = body['MessageSid'];
      const status = body['MessageStatus'].toLowerCase();
      const errCodeNum = Number(body['ErrorCode'] ?? 0);

      if (status === 'delivered') {
        return { providerMsgId: sid, status: 'delivered' };
      }

      if (status === 'failed' || status === 'undelivered' || status === 'canceled') {
        const errorClass: FailureClass = TWILIO_PERMANENT_RECIPIENT_CODES.has(errCodeNum)
          ? 'PERMANENT_RECIPIENT'
          : 'TRANSIENT';
        return {
          providerMsgId: sid,
          status: 'failed',
          errorClass,
          errorCode: errCodeNum ? `TWILIO_${errCodeNum}` : `TWILIO_${status.toUpperCase()}`,
          errorMessage: String(body['ErrorMessage'] ?? `Twilio reported status "${status}"`),
        };
      }

      return {
        providerMsgId: sid,
        status: 'failed',
        errorClass: 'TRANSIENT',
        errorCode: `TWILIO_${status.toUpperCase()}`,
        errorMessage: `Twilio non-terminal status "${status}"`,
      };
    }

    return this.mockAdapter.parseWebhook(body);
  }
}

export function verifyTwilioSignature(
  fullUrl: string,
  params: Record<string, unknown>,
  authToken: string,
  signatureHeader: string
): { ok: boolean; reason?: string } {
  if (!signatureHeader) {
    return { ok: false, reason: 'Missing X-Twilio-Signature header' };
  }

  const keys = Object.keys(params).sort();
  let data = fullUrl;
  for (const k of keys) {
    data += k + String(params[k] ?? '');
  }

  const expected = crypto.createHmac('sha1', authToken).update(data).digest('base64');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(signatureHeader, 'utf8');

  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { ok: false, reason: 'Invalid X-Twilio-Signature' };
  }
  return { ok: true };
}
