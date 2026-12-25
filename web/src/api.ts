export type Channel = 'whatsapp' | 'sms' | 'email';
export type SimulationMode =
  | 'NORMAL'
  | 'TRANSIENT_ERROR'
  | 'PROVIDER_OUTAGE'
  | 'PERMANENT_ERROR'
  | 'ASYNC_TIMEOUT';

export interface FallbackPolicyStep {
  id: string;
  step_order: number;
  channel: Channel;
  provider_config_id: string;
  provider_name: string;
  max_retries: number;
  base_delay_sec: number;
  max_backoff_sec: number;
  ack_timeout_sec: number;
}

export interface FallbackPolicy {
  id: string;
  name: string;
  priority: 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW';
  treat_unacked_as_failure: boolean;
  respect_quiet_hours: boolean;
  steps: FallbackPolicyStep[];
}

export interface NotificationTemplate {
  id: string;
  slug: string;
  name: string;
  channel_variants: Partial<Record<Channel, { subject?: string; body: string }>>;
}

export interface DeliveryAttempt {
  id: string;
  step_order: number;
  attempt_number: number;
  channel: Channel;
  provider_name: string | null;
  provider_msg_id: string | null;
  status: string;
  error_class: string | null;
  error_code: string | null;
  error_message: string | null;
  latency_ms: number | null;
  created_at: string;
}

export interface DeliveryLog {
  id: number;
  job_id: string;
  attempt_id: string | null;
  event_type: string;
  channel: Channel | null;
  details: Record<string, unknown>;
  occurred_at: string;
}

export interface NotificationJob {
  id: string;
  policy_id: string;
  template_id: string | null;
  recipient: {
    email?: string;
    phone_sms?: string;
    phone_whatsapp?: string;
    opt_outs?: Channel[];
  };
  status: string;
  current_step_index: number;
  current_retry: number;
  delivered_channel: Channel | null;
  failure_reason: string | null;
  scheduled_at: string;
  completed_at: string | null;
  created_at: string;
  attempts?: DeliveryAttempt[];
  timeline?: DeliveryLog[];
}

export interface ProviderHealth {
  provider_config_id: string;
  provider_name: string;
  channel: Channel;
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  simulation_mode: SimulationMode;
  consecutive_failures: number;
  recent_error_rate: number;
  recent_sample_count: number;
}

export interface RecurringSchedule {
  id: string;
  name: string;
  cron_expression: string;
  timezone: string;
  policy_id: string;
  template_id: string | null;
  next_run_at: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED';
}

export interface AnalyticsSummary {
  total_jobs: number;
  by_status: Record<string, number>;
  delivered_count: number;
  failed_count: number;
  fallback_rescued_count: number;
  delivery_success_rate_pct: number;
  fallback_recovery_rate_pct: number;
  delivered_by_channel: Record<Channel, number>;
}

function getApiKey(): string {
  try {
    return window.localStorage.getItem('pingu_api_key') || 'pingu_dev_key';
  } catch {
    return 'pingu_dev_key';
  }
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getApiKey()}`,
      ...(init?.headers ?? {}),
    },
    ...init,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const pinguApi = {
  getAnalytics: () => apiFetch<AnalyticsSummary>('/v1/analytics/summary'),
  listProviders: () => apiFetch<{ items: ProviderHealth[] }>('/v1/providers/health'),
  setProviderSimulation: (providerId: string, mode: SimulationMode) =>
    apiFetch(`/v1/providers/${providerId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  listPolicies: () => apiFetch<{ items: FallbackPolicy[] }>('/v1/policies'),
  createPolicy: (payload: unknown) =>
    apiFetch<FallbackPolicy>('/v1/policies', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listTemplates: () => apiFetch<{ items: NotificationTemplate[] }>('/v1/templates'),
  listJobs: () => apiFetch<{ items: NotificationJob[] }>('/v1/notifications?limit=40'),
  getJob: (id: string) => apiFetch<NotificationJob>(`/v1/notifications/${id}`),
  scheduleNotification: (payload: unknown) =>
    apiFetch<{ notification_id: string; status: string }>('/v1/notifications', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  cancelNotification: (id: string) =>
    apiFetch(`/v1/notifications/${id}/cancel`, { method: 'POST', body: '{}' }),
  listSchedules: () => apiFetch<{ items: RecurringSchedule[] }>('/v1/schedules'),
  createSchedule: (payload: unknown) =>
    apiFetch<RecurringSchedule>('/v1/schedules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pauseSchedule: (id: string) =>
    apiFetch(`/v1/schedules/${id}/pause`, { method: 'POST', body: '{}' }),
  resumeSchedule: (id: string) =>
    apiFetch(`/v1/schedules/${id}/resume`, { method: 'POST', body: '{}' }),
  listLogs: (params?: { channel?: string; event_type?: string }) => {
    const qs = new URLSearchParams();
    if (params?.channel) qs.set('channel', params.channel);
    if (params?.event_type) qs.set('event_type', params.event_type);
    return apiFetch<{ items: DeliveryLog[] }>(`/v1/logs?${qs.toString()}`);
  },
  sendInboundWebhook: (
    provider: string,
    payload: {
      provider_msg_id: string;
      status: 'delivered' | 'failed';
      error_class?: string;
      error_code?: string;
      error_message?: string;
    }
  ) =>
    apiFetch(`/v1/webhooks/inbound/${provider}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
