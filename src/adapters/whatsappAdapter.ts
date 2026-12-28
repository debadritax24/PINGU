import type {
  AdapterSendOutcome,
  ChannelAdapter,
  NormalizedWebhookReceipt,
  RenderedChannelMessage,
} from './channelAdapters.ts';
import { getMetaWhatsAppConfig, getProviderTimeoutMs } from './providerConfig.ts';
import type { FetchLike } from './resendAdapter.ts';
import type {
  FailureClass,
  NotificationPayload,
  NotificationTemplate,
  ProviderMode,
  RecipientInfo,
  SimulationMode,
} from '../types.ts';

const META_PERMANENT_RECIPIENT_CODES = new Set([
  131026, // Message undeliverable (recipient not on WhatsApp / version)
  131030, // Recipient phone number not in allowed list
  131047, // Re-engagement message (outside 24h window without template)
  131051, // Unsupported message type
]);

const META_TEMPLATE_ERROR_CODES = new Set([
  132000, // Number of parameters does not match template
  132001, // Template name does not exist in translation
  132005, // Translated text too long
  132012, // Template parameter format mismatch
]);

export class MetaWhatsAppAdapter implements ChannelAdapter {
  public readonly channel = 'whatsapp' as const;
  private readonly mockAdapter: ChannelAdapter;
  private readonly fetchFn: FetchLike;

  constructor(mockAdapter: ChannelAdapter, fetchFn: FetchLike = globalThis.fetch) {
    this.mockAdapter = mockAdapter;
    this.fetchFn = fetchFn;
  }

  public getMode(): ProviderMode {
    return getMetaWhatsAppConfig().mode;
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
    const rendered = this.mockAdapter.renderPayload(recipient, payload, template);
    const vars = payload.variables ?? {};
    const templateParams = Object.values(vars).map((v) => String(v));
    return {
      ...rendered,
      templateParams: templateParams.length > 0 ? templateParams : undefined,
      language: getMetaWhatsAppConfig().defaultLanguage,
    };
  }

  public async send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number,
    _idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome> {
    const envCfg = getMetaWhatsAppConfig();
    const cfg = {
      ...envCfg,
      accessToken: credentialOverrides?.['access_token'] || envCfg.accessToken,
      phoneNumberId: credentialOverrides?.['phone_number_id'] || envCfg.phoneNumberId,
    };

    if (cfg.mode === 'DISABLED') {
      return {
        outcome: 'ERROR',
        errorClass: 'PROVIDER_OUTAGE',
        errorCode: 'PROVIDER_DISABLED',
        errorMessage: 'WhatsApp provider (Meta Cloud API) is disabled',
        latencyMs: 0,
      };
    }

    if (cfg.mode === 'MOCK') {
      return this.mockAdapter.send(message, simulationMode, attemptNumber);
    }

    // REAL mode — never silently fall back to MOCK
    if (!cfg.accessToken || !cfg.phoneNumberId) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: 'PROVIDER_MISCONFIGURED',
        errorMessage: 'META_WA_ACCESS_TOKEN and META_WA_PHONE_NUMBER_ID are required for REAL mode',
        latencyMs: 0,
      };
    }

    const start = Date.now();
    try {
      const toNormalized = message.to.replace(/[^\d]/g, '');
      const bodyPayload: Record<string, unknown> = message.providerTemplateId
        ? {
            messaging_product: 'whatsapp',
            to: toNormalized,
            type: 'template',
            template: {
              name: message.providerTemplateId,
              language: { code: message.language ?? cfg.defaultLanguage },
              ...(message.templateParams && message.templateParams.length > 0
                ? {
                    components: [
                      {
                        type: 'body',
                        parameters: message.templateParams.map((text) => ({ type: 'text', text })),
                      },
                    ],
                  }
                : {}),
            },
          }
        : {
            messaging_product: 'whatsapp',
            to: toNormalized,
            type: 'text',
            text: { body: message.body },
          };

      const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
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

      const messages = parsed['messages'];
      if (res.ok && Array.isArray(messages) && messages[0] && typeof messages[0] === 'object') {
        const msgId = (messages[0] as Record<string, unknown>)['id'];
        if (typeof msgId === 'string' && msgId) {
          return {
            outcome: 'ACCEPTED_ASYNC',
            providerMsgId: msgId,
            latencyMs,
          };
        }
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
          errorCode: 'META_WA_TIMEOUT_UNCERTAIN',
          errorMessage: `Meta WhatsApp request timed out; delivery outcome uncertain: ${msg}`,
          latencyMs,
        };
      }

      return {
        outcome: 'ERROR',
        errorClass: 'TRANSIENT',
        errorCode: 'META_WA_NETWORK_ERROR',
        errorMessage: `Meta WhatsApp network error: ${msg}`,
        latencyMs,
      };
    }
  }

  private classifyHttpError(
    status: number,
    parsed: Record<string, unknown>,
    latencyMs: number
  ): AdapterSendOutcome {
    const errObj = (parsed['error'] ?? {}) as Record<string, unknown>;
    const codeNum = Number(errObj['code'] ?? 0);
    const errMsg = String(errObj['message'] ?? parsed['message'] ?? `Meta HTTP ${status}`);
    const errCode = codeNum ? `WA_${codeNum}` : `WA_HTTP_${status}`;

    if (status === 401 || status === 403 || codeNum === 190 || codeNum === 10 || codeNum === 200) {
      return {
        outcome: 'ERROR',
        errorClass: 'AUTHENTICATION_ERROR',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 429 || codeNum === 130429 || codeNum === 80007 || codeNum === 4 || codeNum === 17) {
      return {
        outcome: 'ERROR',
        errorClass: 'RATE_LIMITED',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (META_PERMANENT_RECIPIENT_CODES.has(codeNum)) {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_RECIPIENT',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (META_TEMPLATE_ERROR_CODES.has(codeNum)) {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_CONTENT',
        errorCode: errCode,
        errorMessage: errMsg,
        latencyMs,
      };
    }

    if (status === 400) {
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

  public parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt {
    // Support Meta WhatsApp Cloud API webhook payload
    const entry = body['entry'];
    if (Array.isArray(entry) && entry[0] && typeof entry[0] === 'object') {
      const changes = (entry[0] as Record<string, unknown>)['changes'];
      if (Array.isArray(changes) && changes[0] && typeof changes[0] === 'object') {
        const val = (changes[0] as Record<string, unknown>)['value'];
        if (val && typeof val === 'object') {
          const statuses = (val as Record<string, unknown>)['statuses'];
          if (Array.isArray(statuses) && statuses[0] && typeof statuses[0] === 'object') {
            const st = statuses[0] as Record<string, unknown>;
            const msgId = String(st['id'] ?? '');
            const statusStr = String(st['status'] ?? '').toLowerCase();
            if (!msgId) {
              throw new Error('Meta WhatsApp webhook status missing id');
            }
            if (statusStr === 'delivered' || statusStr === 'read') {
              return { providerMsgId: msgId, status: 'delivered' };
            }
            if (statusStr === 'failed') {
              const errs = st['errors'];
              const firstErr = Array.isArray(errs) && errs[0] ? (errs[0] as Record<string, unknown>) : {};
              const codeNum = Number(firstErr['code'] ?? 0);
              const errorClass: FailureClass = META_PERMANENT_RECIPIENT_CODES.has(codeNum)
                ? 'PERMANENT_RECIPIENT'
                : META_TEMPLATE_ERROR_CODES.has(codeNum)
                  ? 'PERMANENT_CONTENT'
                  : 'TRANSIENT';
              return {
                providerMsgId: msgId,
                status: 'failed',
                errorClass,
                errorCode: codeNum ? String(codeNum) : 'WA_FAILED',
                errorMessage: String(firstErr['title'] ?? firstErr['message'] ?? 'WhatsApp delivery failed'),
              };
            }
          }
        }
      }
    }

    return this.mockAdapter.parseWebhook(body);
  }
}
