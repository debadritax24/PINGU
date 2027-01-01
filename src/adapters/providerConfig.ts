import type { Channel, ProviderMode } from '../shared/types.ts';

export interface ResendConfig {
  mode: ProviderMode;
  apiKey: string;
  fromEmail: string;
  webhookSecret: string;
}

export interface TwilioConfig {
  mode: ProviderMode;
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export interface MetaWhatsAppConfig {
  mode: ProviderMode;
  accessToken: string;
  phoneNumberId: string;
  businessAccountId: string;
  appSecret: string;
  defaultLanguage: string;
}

export type WhatsAppProviderKind = 'meta' | 'twilio';

export interface TwilioWhatsAppConfig {
  mode: ProviderMode;
  accountSid: string;
  authToken: string;
  fromNumber: string;
}

export function getWhatsAppProvider(): WhatsAppProviderKind {
  const raw = (process.env['PINGU_WHATSAPP_PROVIDER'] ?? 'meta').trim().toLowerCase();
  return raw === 'twilio' ? 'twilio' : 'meta';
}

export function normalizeWhatsAppAddress(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.toLowerCase().startsWith('whatsapp:') ? trimmed : `whatsapp:${trimmed}`;
}

export function getTwilioWhatsAppConfig(): TwilioWhatsAppConfig {
  const rawFrom = (process.env['TWILIO_WHATSAPP_FROM'] ?? '').trim();
  return {
    mode: parseMode(process.env['PINGU_WHATSAPP_MODE']),
    accountSid: (process.env['TWILIO_ACCOUNT_SID'] ?? '').trim(),
    authToken: (process.env['TWILIO_AUTH_TOKEN'] ?? '').trim(),
    fromNumber: normalizeWhatsAppAddress(rawFrom),
  };
}

function parseMode(raw: string | undefined): ProviderMode {
  const upper = (raw ?? 'MOCK').trim().toUpperCase();
  if (upper === 'REAL' || upper === 'DISABLED' || upper === 'MOCK') {
    return upper;
  }
  return 'MOCK';
}

export function getProviderTimeoutMs(): number {
  const parsed = Number(process.env['PINGU_PROVIDER_TIMEOUT_MS'] ?? 8000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8000;
}

export function getResendConfig(): ResendConfig {
  return {
    mode: parseMode(process.env['PINGU_EMAIL_MODE']),
    apiKey: (process.env['RESEND_API_KEY'] ?? '').trim(),
    fromEmail: (process.env['RESEND_FROM_EMAIL'] ?? '').trim(),
    webhookSecret: (process.env['RESEND_WEBHOOK_SECRET'] ?? '').trim(),
  };
}

export function getTwilioConfig(): TwilioConfig {
  return {
    mode: parseMode(process.env['PINGU_SMS_MODE']),
    accountSid: (process.env['TWILIO_ACCOUNT_SID'] ?? '').trim(),
    authToken: (process.env['TWILIO_AUTH_TOKEN'] ?? '').trim(),
    fromNumber: (process.env['TWILIO_FROM_NUMBER'] ?? '').trim(),
  };
}

export function getMetaWhatsAppConfig(): MetaWhatsAppConfig {
  return {
    mode: parseMode(process.env['PINGU_WHATSAPP_MODE']),
    accessToken: (process.env['META_WA_ACCESS_TOKEN'] ?? '').trim(),
    phoneNumberId: (process.env['META_WA_PHONE_NUMBER_ID'] ?? '').trim(),
    businessAccountId: (process.env['META_WA_BUSINESS_ACCOUNT_ID'] ?? '').trim(),
    appSecret: (process.env['META_WA_APP_SECRET'] ?? '').trim(),
    defaultLanguage: (process.env['META_WA_DEFAULT_LANG'] ?? 'en_US').trim() || 'en_US',
  };
}

export function validateChannelProviderConfig(channel: Channel): {
  mode: ProviderMode;
  valid: boolean;
  reason?: string;
} {
  if (channel === 'email') {
    const cfg = getResendConfig();
    if (cfg.mode !== 'REAL') return { mode: cfg.mode, valid: cfg.mode === 'MOCK' };
    if (!cfg.apiKey) return { mode: cfg.mode, valid: false, reason: 'Missing RESEND_API_KEY' };
    if (!cfg.fromEmail) return { mode: cfg.mode, valid: false, reason: 'Missing RESEND_FROM_EMAIL' };
    return { mode: cfg.mode, valid: true };
  }

  if (channel === 'sms') {
    const cfg = getTwilioConfig();
    if (cfg.mode !== 'REAL') return { mode: cfg.mode, valid: cfg.mode === 'MOCK' };
    if (!cfg.accountSid) return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_ACCOUNT_SID' };
    if (!cfg.authToken) return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_AUTH_TOKEN' };
    if (!cfg.fromNumber) return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_FROM_NUMBER' };
    return { mode: cfg.mode, valid: true };
  }

  if (getWhatsAppProvider() === 'twilio') {
    const cfg = getTwilioWhatsAppConfig();
    if (cfg.mode !== 'REAL') return { mode: cfg.mode, valid: cfg.mode === 'MOCK' };
    if (!cfg.accountSid) return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_ACCOUNT_SID' };
    if (!cfg.authToken) return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_AUTH_TOKEN' };
    if (!cfg.fromNumber) {
      return { mode: cfg.mode, valid: false, reason: 'Missing TWILIO_WHATSAPP_FROM' };
    }
    return { mode: cfg.mode, valid: true };
  }

  const cfg = getMetaWhatsAppConfig();
  if (cfg.mode !== 'REAL') return { mode: cfg.mode, valid: cfg.mode === 'MOCK' };
  if (!cfg.accessToken) return { mode: cfg.mode, valid: false, reason: 'Missing META_WA_ACCESS_TOKEN' };
  if (!cfg.phoneNumberId) {
    return { mode: cfg.mode, valid: false, reason: 'Missing META_WA_PHONE_NUMBER_ID' };
  }
  return { mode: cfg.mode, valid: true };
}
