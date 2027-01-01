import type {
  AnalyticsSummary,
  ApiKeyRecord,
  ApiKeyRole,
  AttemptStatus,
  Channel,
  ChannelTemplateVariant,
  CircuitState,
  DeliveryAttempt,
  DeliveryLog,
  FailureClass,
  FallbackPolicy,
  FallbackPolicyStep,
  JobStatus,
  NotificationJob as BaseNotificationJob,
  NotificationPayload,
  NotificationTemplate,
  OutboundWebhookDelivery,
  PolicyPriority,
  ProviderConfig,
  ProviderHealthStatus,
  ProviderMode,
  RecipientInfo,
  RecurringSchedule,
  SimulationMode,
  TenantInfo,
} from '../../src/shared/types.ts';

export type {
  AnalyticsSummary,
  ApiKeyRecord,
  ApiKeyRole,
  AttemptStatus,
  Channel,
  ChannelTemplateVariant,
  CircuitState,
  DeliveryAttempt,
  DeliveryLog,
  FailureClass,
  FallbackPolicy,
  FallbackPolicyStep,
  JobStatus,
  NotificationPayload,
  NotificationTemplate,
  OutboundWebhookDelivery,
  PolicyPriority,
  ProviderConfig,
  ProviderHealthStatus,
  ProviderMode,
  RecipientInfo,
  RecurringSchedule,
  SimulationMode,
  TenantInfo,
};

export type ProviderHealth = ProviderHealthStatus;

export interface NotificationJob extends BaseNotificationJob {
  attempts?: DeliveryAttempt[];
  timeline?: DeliveryLog[];
}

export function getApiKey(): string {
  try {
    const stored = window.localStorage.getItem('pingu_api_key')?.trim();
    if (stored) return stored;
  } catch {
    // ignore storage errors
  }
  return import.meta.env?.DEV ? 'pingu_dev_key' : '';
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
  const token = getApiKey();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string> | undefined) ?? {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    ...init,
    headers,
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
  rotateTenantWebhookSecret: () =>
    apiFetch<{ webhook_secret: string }>('/v1/tenant/webhook/rotate-secret', {
      method: 'POST',
      body: '{}',
    }),
  listWebhookDeliveries: (limit: number = 20) =>
    apiFetch<{ items: OutboundWebhookDelivery[] }>(`/v1/tenant/webhook/deliveries?limit=${limit}`),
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

  listJobs: (limit: number = 200) =>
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
  duplicateNotification: (id: string, scheduled_at?: string | null) =>
    apiFetch<{ notification_id: string; status: string }>(`/v1/notifications/${id}/duplicate`, {
      method: 'POST',
      body: JSON.stringify(scheduled_at !== undefined ? { scheduled_at } : {}),
    }),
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
  updateSchedule: (id: string, payload: unknown) =>
    apiFetch<RecurringSchedule>(`/v1/schedules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteSchedule: (id: string) =>
    apiFetch<{ id: string; deleted: boolean }>(`/v1/schedules/${id}`, {
      method: 'DELETE',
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
    apiFetch('/v1/simulator/webhook', {
      method: 'POST',
      body: JSON.stringify({ provider, ...payload }),
    }),

  listSimulatorRuns: () => apiFetch<{ items: NotificationJob[] }>('/v1/simulator/runs'),
  runSimulator: (payload: {
    scenario_id: string;
    policy_id?: string;
    recipient?: NotificationJob['recipient'];
    custom_message?: string;
  }) =>
    apiFetch<{
      notification_id: string;
      scenario_id: string;
      policy_id: string;
      recovery_job_id?: string | null;
      simulated: boolean;
    }>('/v1/simulator/run', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  resetSimulator: () =>
    apiFetch<{ reset: boolean }>('/v1/simulator/reset', { method: 'POST', body: '{}' }),
};
