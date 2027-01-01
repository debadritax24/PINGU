import crypto from 'node:crypto';
import { interpolateTemplate } from '../shared/template.ts';
import type {
  Channel,
  ChannelTemplateVariant,
  FailureClass,
  NotificationPayload,
  NotificationTemplate,
  ProviderMode,
  RecipientInfo,
  SimulationMode,
} from '../shared/types.ts';
import { getWhatsAppProvider } from './providerConfig.ts';
import { ResendEmailAdapter } from './resendAdapter.ts';
import { TwilioSmsAdapter, TwilioWhatsAppAdapter } from './twilioAdapter.ts';
import { MetaWhatsAppAdapter } from './whatsappAdapter.ts';

export interface RenderedChannelMessage {
  channel: Channel;
  to: string;
  subject?: string;
  body: string;
  rawBodyTemplate?: string;
  html?: string;
  providerTemplateId?: string;
  templateParams?: string[];
  language?: string;
}

export type AdapterSendOutcome =
  | {
      outcome: 'DELIVERED_SYNC';
      providerMsgId: string;
      latencyMs: number;
    }
  | {
      outcome: 'ACCEPTED_ASYNC';
      providerMsgId: string;
      latencyMs: number;
    }
  | {
      outcome: 'ERROR';
      errorClass: FailureClass;
      errorCode: string;
      errorMessage: string;
      latencyMs: number;
    };

export interface NormalizedWebhookReceipt {
  providerMsgId: string;
  status: 'delivered' | 'failed' | 'pending';
  errorClass?: FailureClass;
  errorCode?: string;
  errorMessage?: string;
}

export interface ChannelAdapter {
  readonly channel: Channel;
  getMode(): ProviderMode;
  getContact(recipient: RecipientInfo): string | undefined;
  validateContact(contact: string): { valid: boolean; reason?: string };
  renderPayload(
    recipient: RecipientInfo,
    payload: NotificationPayload,
    template?: NotificationTemplate
  ): RenderedChannelMessage;
  send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number,
    idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome>;
  getStatus?(
    providerMsgId: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<'delivered' | 'failed' | 'pending' | 'unknown'>;
  parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt;
}

function resolveVariant(
  channel: Channel,
  payload: NotificationPayload,
  template?: NotificationTemplate
): ChannelTemplateVariant {
  const override = payload.message_override?.[channel];
  const tplVariant = template?.channel_variants?.[channel];
  const fallbackTemplateVariant =
    template?.channel_variants?.email ??
    template?.channel_variants?.sms ??
    template?.channel_variants?.whatsapp;
  const fallbackOverrideVariant =
    payload.message_override?.sms ??
    payload.message_override?.email ??
    payload.message_override?.whatsapp;

  const fallbackBody =
    override?.body ??
    tplVariant?.body ??
    fallbackOverrideVariant?.body ??
    fallbackTemplateVariant?.body ??
    'Notification from PINGU';

  return {
    subject: override?.subject ?? tplVariant?.subject ?? fallbackTemplateVariant?.subject,
    body: fallbackBody,
    provider_template_id: override?.provider_template_id ?? tplVariant?.provider_template_id,
  };
}

class BaseSimulatedAdapter implements ChannelAdapter {
  public readonly channel: Channel;
  private readonly msgPrefix: string;

  constructor(channel: Channel, msgPrefix: string) {
    this.channel = channel;
    this.msgPrefix = msgPrefix;
  }

  public getMode(): ProviderMode {
    return 'MOCK';
  }

  public getContact(recipient: RecipientInfo): string | undefined {
    if (this.channel === 'email') return recipient.email?.trim() || undefined;
    if (this.channel === 'sms') return recipient.phone_sms?.trim() || undefined;
    return recipient.phone_whatsapp?.trim() || undefined;
  }

  public validateContact(contact: string): { valid: boolean; reason?: string } {
    if (this.channel === 'email') {
      const ok = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact);
      return ok ? { valid: true } : { valid: false, reason: 'INVALID_EMAIL_FORMAT' };
    }
    const normalized = contact.replace(/[\s()-]/g, '');
    const ok = /^\+?[1-9]\d{6,14}$/.test(normalized);
    return ok ? { valid: true } : { valid: false, reason: 'INVALID_PHONE_FORMAT' };
  }

  public renderPayload(
    recipient: RecipientInfo,
    payload: NotificationPayload,
    template?: NotificationTemplate
  ): RenderedChannelMessage {
    const to = this.getContact(recipient) ?? '';
    const variant = resolveVariant(this.channel, payload, template);
    const vars = payload.variables ?? {};
    return {
      channel: this.channel,
      to,
      subject: variant.subject ? interpolateTemplate(variant.subject, vars) : undefined,
      body: interpolateTemplate(variant.body, vars),
      rawBodyTemplate: variant.body,
      providerTemplateId: variant.provider_template_id,
    };
  }

  public async send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number
  ): Promise<AdapterSendOutcome> {
    const start = Date.now();
    // Deterministic tiny delay simulating provider network I/O
    await new Promise((r) => setTimeout(r, 15));
    const latencyMs = Date.now() - start;

    // 1. Provider-level simulation mode overrides (useful for live dashboard testing)
    if (simulationMode === 'PROVIDER_OUTAGE') {
      return {
        outcome: 'ERROR',
        errorClass: 'PROVIDER_OUTAGE',
        errorCode: '503_CIRCUIT_OPEN',
        errorMessage: `${this.channel} provider is in simulated outage`,
        latencyMs,
      };
    }

    if (simulationMode === 'TRANSIENT_ERROR') {
      return {
        outcome: 'ERROR',
        errorClass: 'TRANSIENT',
        errorCode: '429_RATE_LIMITED',
        errorMessage: `Simulated transient throttling on ${this.channel} (attempt ${attemptNumber})`,
        latencyMs,
      };
    }

    if (simulationMode === 'PERMANENT_ERROR') {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_RECIPIENT',
        errorCode: this.channel === 'whatsapp' ? '131026' : this.channel === 'sms' ? '21211' : '550_BOUNCE',
        errorMessage: `Simulated permanent recipient failure on ${this.channel}`,
        latencyMs,
      };
    }

    if (simulationMode === 'ASYNC_TIMEOUT') {
      return {
        outcome: 'ACCEPTED_ASYNC',
        providerMsgId: `${this.msgPrefix}_${crypto.randomBytes(5).toString('hex')}`,
        latencyMs,
      };
    }

    if (simulationMode === 'UNCERTAIN_TIMEOUT') {
      return {
        outcome: 'ERROR',
        errorClass: 'UNKNOWN',
        errorCode: 'GATEWAY_TIMEOUT_UNCERTAIN',
        errorMessage: `Request timed out after ${this.channel} dispatch; delivery outcome unknown`,
        latencyMs,
      };
    }

    // 2. Contact-pattern rules for repeatable end-to-end scenario testing
    const target = message.to.toLowerCase();
    if (
      target.includes('nowhatsapp') ||
      target.endsWith('0001') ||
      (this.channel === 'whatsapp' && target.endsWith('1111'))
    ) {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_RECIPIENT',
        errorCode: '131026',
        errorMessage: 'Recipient phone number is not registered on WhatsApp',
        latencyMs,
      };
    }

    if (target.includes('bounce') || target.endsWith('0002')) {
      return {
        outcome: 'ERROR',
        errorClass: 'PERMANENT_RECIPIENT',
        errorCode: this.channel === 'email' ? '550_5_1_1' : 'CARRIER_UNREACHABLE',
        errorMessage: `Permanent delivery failure for ${message.to}`,
        latencyMs,
      };
    }

    if (target.includes('retry') && attemptNumber === 1) {
      return {
        outcome: 'ERROR',
        errorClass: 'TRANSIENT',
        errorCode: '503_TIMEOUT',
        errorMessage: `Temporary upstream timeout on attempt #1 for ${this.channel}`,
        latencyMs,
      };
    }

    if (target.includes('uncertain') || target.endsWith('0004')) {
      return {
        outcome: 'ERROR',
        errorClass: 'UNKNOWN',
        errorCode: 'GATEWAY_TIMEOUT_UNCERTAIN',
        errorMessage: `Ambiguous gateway timeout on ${this.channel}; reconciliation required`,
        latencyMs,
      };
    }

    if (target.includes('async') || target.endsWith('0003')) {
      return {
        outcome: 'ACCEPTED_ASYNC',
        providerMsgId: `${this.msgPrefix}_${crypto.randomBytes(5).toString('hex')}`,
        latencyMs,
      };
    }

    return {
      outcome: 'DELIVERED_SYNC',
      providerMsgId: `${this.msgPrefix}_${crypto.randomBytes(5).toString('hex')}`,
      latencyMs,
    };
  }

  public parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt {
    const providerMsgId = String(body['provider_msg_id'] ?? '');
    const rawStatus = String(body['status'] ?? '').toLowerCase();
    if (!providerMsgId) {
      throw new Error('Webhook payload missing provider_msg_id');
    }

    if (rawStatus === 'delivered' || rawStatus === 'read') {
      return { providerMsgId, status: 'delivered' };
    }
    if (rawStatus === 'sent' || rawStatus === 'queued' || rawStatus === 'sending') {
      return { providerMsgId, status: 'pending' };
    }

    const rawClass = String(body['error_class'] ?? 'PERMANENT_RECIPIENT').toUpperCase();
    const errorClass: FailureClass =
      rawClass === 'TRANSIENT' ||
      rawClass === 'PERMANENT_RECIPIENT' ||
      rawClass === 'PERMANENT_CONTENT' ||
      rawClass === 'PROVIDER_OUTAGE'
        ? rawClass
        : 'PERMANENT_RECIPIENT';

    return {
      providerMsgId,
      status: 'failed',
      errorClass,
      errorCode: String(body['error_code'] ?? 'PROVIDER_FAILED'),
      errorMessage: String(body['error_message'] ?? `Provider reported status "${rawStatus}"`),
    };
  }
}

class WhatsAppRouterAdapter implements ChannelAdapter {
  public readonly channel = 'whatsapp' as const;
  private readonly meta: MetaWhatsAppAdapter;
  private readonly twilio: TwilioWhatsAppAdapter;

  constructor(mockAdapter: ChannelAdapter) {
    this.meta = new MetaWhatsAppAdapter(mockAdapter);
    this.twilio = new TwilioWhatsAppAdapter(mockAdapter);
  }

  private active(): ChannelAdapter {
    return getWhatsAppProvider() === 'twilio' ? this.twilio : this.meta;
  }

  public getMode(): ProviderMode {
    return this.active().getMode();
  }

  public getContact(recipient: RecipientInfo): string | undefined {
    return this.active().getContact(recipient);
  }

  public validateContact(contact: string): { valid: boolean; reason?: string } {
    return this.active().validateContact(contact);
  }

  public renderPayload(
    recipient: RecipientInfo,
    payload: NotificationPayload,
    template?: NotificationTemplate
  ): RenderedChannelMessage {
    return this.active().renderPayload(recipient, payload, template);
  }

  public send(
    message: RenderedChannelMessage,
    simulationMode: SimulationMode,
    attemptNumber: number,
    idempotencyKey?: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<AdapterSendOutcome> {
    return this.active().send(
      message,
      simulationMode,
      attemptNumber,
      idempotencyKey,
      credentialOverrides
    );
  }

  public async getStatus(
    providerMsgId: string,
    credentialOverrides?: Record<string, string> | null
  ): Promise<'delivered' | 'failed' | 'pending' | 'unknown'> {
    const adapter = this.active();
    return adapter.getStatus ? adapter.getStatus(providerMsgId, credentialOverrides) : 'unknown';
  }

  public parseWebhook(body: Record<string, unknown>): NormalizedWebhookReceipt {
    return this.active().parseWebhook(body);
  }
}

export const CHANNEL_ADAPTERS: Record<Channel, ChannelAdapter> = {
  whatsapp: new WhatsAppRouterAdapter(new BaseSimulatedAdapter('whatsapp', 'wa')),
  sms: new TwilioSmsAdapter(new BaseSimulatedAdapter('sms', 'sm')),
  email: new ResendEmailAdapter(new BaseSimulatedAdapter('email', 'em')),
};

export function extractProviderMessageId(body: Record<string, unknown>): string {
  if (typeof body['provider_msg_id'] === 'string' && body['provider_msg_id']) {
    return body['provider_msg_id'];
  }
  if (typeof body['MessageSid'] === 'string' && body['MessageSid']) {
    return body['MessageSid'];
  }
  const data = body['data'];
  if (data && typeof data === 'object' && typeof (data as Record<string, unknown>)['email_id'] === 'string') {
    return String((data as Record<string, unknown>)['email_id']);
  }
  const entry = body['entry'];
  if (Array.isArray(entry) && entry[0] && typeof entry[0] === 'object') {
    const changes = (entry[0] as Record<string, unknown>)['changes'];
    if (Array.isArray(changes) && changes[0] && typeof changes[0] === 'object') {
      const val = (changes[0] as Record<string, unknown>)['value'];
      if (val && typeof val === 'object') {
        const statuses = (val as Record<string, unknown>)['statuses'];
        if (Array.isArray(statuses) && statuses[0] && typeof statuses[0] === 'object') {
          const id = (statuses[0] as Record<string, unknown>)['id'];
          if (typeof id === 'string' && id) return id;
        }
      }
    }
  }
  return '';
}
