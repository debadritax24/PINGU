export type Channel = 'whatsapp' | 'sms' | 'email';
export type ProviderMode = 'MOCK' | 'REAL' | 'DISABLED';
export type ApiKeyRole = 'ADMIN' | 'DEVELOPER' | 'VIEWER';
export type PolicyPriority = 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW';
export type SimulationMode =
  | 'NORMAL'
  | 'TRANSIENT_ERROR'
  | 'PROVIDER_OUTAGE'
  | 'PERMANENT_ERROR'
  | 'ASYNC_TIMEOUT'
  | 'UNCERTAIN_TIMEOUT';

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
  priority: PolicyPriority;
  treat_unacked_as_failure: boolean;
  respect_quiet_hours: boolean;
  created_at: string;
  steps: FallbackPolicyStep[];
}

export interface NotificationTemplate {
  id: string;
  slug: string;
  name: string;
  channel_variants: Partial<
    Record<Channel, { subject?: string; body: string; provider_template_id?: string }>
  >;
  created_at: string;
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
  updated_at: string;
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
  recurring_schedule_id: string | null;
  recipient: {
    email?: string;
    phone_sms?: string;
    phone_whatsapp?: string;
    timezone?: string;
    opt_outs?: Channel[];
  };
  payload: {
    variables?: Record<string, string>;
    message_override?: Partial<Record<Channel, { subject?: string; body: string }>>;
  };
  metadata: Record<string, unknown>;
  status: string;
  current_step_index: number;
  current_retry: number;
  delivered_channel: Channel | null;
  failure_reason: string | null;
  last_error: string | null;
  scheduled_at: string;
  next_retry_at: string | null;
  ack_deadline_at: string | null;
  expires_at: string | null;
  completed_at: string | null;
  created_at: string;
  attempts?: DeliveryAttempt[];
  timeline?: DeliveryLog[];
}

export interface ProviderHealth {
  provider_config_id: string;
  provider_name: string;
  channel: Channel;
  provider_mode: ProviderMode;
  configured: boolean;
  has_tenant_credentials?: boolean;
  circuit_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  simulation_mode: SimulationMode;
  consecutive_failures: number;
  recent_error_rate: number;
  recent_sample_count: number;
  opened_until: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
}

export interface RecurringSchedule {
  id: string;
  name: string;
  cron_expression: string;
  timezone: string;
  policy_id: string;
  template_id: string | null;
  recipient: NotificationJob['recipient'];
  next_run_at: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED';
  created_at: string;
}

export interface AnalyticsSummary {
  total_jobs: number;
  by_status: Record<string, number>;
  delivered_count: number;
  failed_count: number;
  fallback_rescued_count: number;
  delivery_success_rate_pct: number;
  fallback_recovery_rate_pct: number;
  avg_delivery_ms: number;
  total_attempts: number;
  retry_attempts: number;
  delivered_by_channel: Record<Channel, number>;
  channel_stats: Record<Channel, { total: number; delivered: number; failed: number }>;
  failure_reasons: Array<{ reason: string; count: number }>;
  daily_volume: Array<{ day: string; total: number; delivered: number; failed: number }>;
}

export interface ApiKeyRecord {
  id: string;
  tenant_id: string;
  name: string;
  key_prefix: string;
  role: ApiKeyRole;
  is_active: boolean;
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface TenantInfo {
  id: string;
  name: string;
  webhook_url: string | null;
  created_at: string;
}

export function getApiKey(): string {
  try {
    return window.localStorage.getItem('pingu_api_key') || 'pingu_dev_key';
  } catch {
    return 'pingu_dev_key';
  }
}

export function setApiKey(key: string): void {
  try {
    if (key.trim()) {
      window.localStorage.setItem('pingu_api_key', key.trim());
    } else {
      window.localStorage.removeItem('pingu_api_key');
    }
  } catch {
    // ignore storage errors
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
  getTenant: () => apiFetch<TenantInfo>('/v1/tenant'),
  updateTenantWebhook: (webhook_url: string | null) =>
    apiFetch<{ webhook_url: string | null }>('/v1/tenant/webhook', {
      method: 'PUT',
      body: JSON.stringify({ webhook_url }),
    }),
  listApiKeys: () => apiFetch<{ items: ApiKeyRecord[] }>('/v1/auth/keys'),
  createApiKey: (payload: { name: string; role: ApiKeyRole; expires_at?: string | null }) =>
    apiFetch<{ api_key: string; record: ApiKeyRecord }>('/v1/auth/keys', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  rotateApiKey: (id: string) =>
    apiFetch<{ api_key: string; record: ApiKeyRecord }>(`/v1/auth/keys/${id}/rotate`, {
      method: 'POST',
      body: '{}',
    }),
  revokeApiKey: (id: string) =>
    apiFetch<{ id: string; revoked: boolean }>(`/v1/auth/keys/${id}/revoke`, {
      method: 'POST',
      body: '{}',
    }),

  getAnalytics: () => apiFetch<AnalyticsSummary>('/v1/analytics/summary'),
  listProviders: () => apiFetch<{ items: ProviderHealth[] }>('/v1/providers/health'),
  setProviderSimulation: (providerId: string, mode: SimulationMode) =>
    apiFetch(`/v1/providers/${providerId}/simulate`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  setProviderCredentials: (providerId: string, credentials: Record<string, string>) =>
    apiFetch<{ provider_config_id: string; configured: boolean; has_tenant_credentials: boolean }>(
      `/v1/providers/${providerId}/credentials`,
      {
        method: 'PUT',
        body: JSON.stringify({ credentials }),
      }
    ),
  clearProviderCredentials: (providerId: string) =>
    apiFetch<{ provider_config_id: string; cleared: boolean; has_tenant_credentials: boolean }>(
      `/v1/providers/${providerId}/credentials`,
      {
        method: 'DELETE',
        body: '{}',
      }
    ),

  listPolicies: () => apiFetch<{ items: FallbackPolicy[] }>('/v1/policies'),
  createPolicy: (payload: unknown) =>
    apiFetch<FallbackPolicy>('/v1/policies', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updatePolicy: (id: string, payload: unknown) =>
    apiFetch<FallbackPolicy>(`/v1/policies/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deletePolicy: (id: string) =>
    apiFetch<{ id: string; deleted: boolean }>(`/v1/policies/${id}`, {
      method: 'DELETE',
    }),

  listTemplates: () => apiFetch<{ items: NotificationTemplate[] }>('/v1/templates'),
  createTemplate: (payload: unknown) =>
    apiFetch<NotificationTemplate>('/v1/templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateTemplate: (id: string, payload: unknown) =>
    apiFetch<NotificationTemplate>(`/v1/templates/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteTemplate: (id: string) =>
    apiFetch<{ id: string; deleted: boolean }>(`/v1/templates/${id}`, {
      method: 'DELETE',
    }),

  listJobs: (limit: number = 150) =>
    apiFetch<{ items: NotificationJob[] }>(`/v1/notifications?limit=${limit}`),
  getJob: (id: string) => apiFetch<NotificationJob>(`/v1/notifications/${id}`),
  scheduleNotification: (payload: unknown) =>
    apiFetch<{ notification_id: string; status: string }>('/v1/notifications', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  rescheduleNotification: (id: string, scheduled_at: string) =>
    apiFetch(`/v1/notifications/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ scheduled_at }),
    }),
  cancelNotification: (id: string) =>
    apiFetch(`/v1/notifications/${id}/cancel`, { method: 'POST', body: '{}' }),
  reconcileNotification: (id: string, resolution: 'delivered' | 'failed', reason?: string) =>
    apiFetch(`/v1/notifications/${id}/reconcile`, {
      method: 'POST',
      body: JSON.stringify({ resolution, reason }),
    }),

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

  listLogs: (params?: { channel?: string; event_type?: string; job_id?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (params?.channel) qs.set('channel', params.channel);
    if (params?.event_type) qs.set('event_type', params.event_type);
    if (params?.job_id) qs.set('job_id', params.job_id);
    if (params?.limit) qs.set('limit', String(params.limit));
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

  listSimulatorRuns: () => apiFetch<{ items: NotificationJob[] }>('/v1/simulator/runs'),
  runSimulator: (payload: {
    scenario_id: string;
    policy_id?: string;
    recipient?: NotificationJob['recipient'];
    custom_message?: string;
  }) =>
    apiFetch<{ notification_id: string; scenario_id: string; policy_id: string; simulated: boolean }>(
      '/v1/simulator/run',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    ),
  resetSimulator: () =>
    apiFetch<{ reset: boolean }>('/v1/simulator/reset', { method: 'POST', body: '{}' }),
};
