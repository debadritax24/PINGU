export type Channel = 'whatsapp' | 'sms' | 'email';

export type FailureClass =
  | 'TRANSIENT'
  | 'PERMANENT_RECIPIENT'
  | 'PERMANENT_CONTENT'
  | 'PROVIDER_OUTAGE'
  | 'RATE_LIMITED'
  | 'AUTHENTICATION_ERROR'
  | 'INVALID_REQUEST'
  | 'UNKNOWN';

export type JobStatus =
  | 'SCHEDULED'
  | 'QUEUED'
  | 'DISPATCHING'
  | 'RETRY_WAIT'
  | 'AWAITING_ACK'
  | 'RECONCILIATION_REQUIRED'
  | 'DELIVERED'
  | 'FAILED'
  | 'CANCELED'
  | 'EXPIRED';

export type AttemptStatus =
  | 'SKIPPED'
  | 'AWAITING_ACK'
  | 'UNKNOWN'
  | 'DELIVERED'
  | 'LATE_DELIVERED'
  | 'RETRY_SCHEDULED'
  | 'TIMED_OUT'
  | 'FAILED';

export type PolicyPriority = 'CRITICAL' | 'HIGH' | 'NORMAL' | 'LOW';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export type ProviderMode = 'MOCK' | 'REAL' | 'DISABLED';

export type SimulationMode =
  | 'NORMAL'
  | 'TRANSIENT_ERROR'
  | 'PROVIDER_OUTAGE'
  | 'PERMANENT_ERROR'
  | 'ASYNC_TIMEOUT'
  | 'UNCERTAIN_TIMEOUT';

export interface ProviderConfig {
  id: string;
  tenant_id: string;
  channel: Channel;
  provider_name: string;
  is_active: boolean;
  has_tenant_credentials?: boolean;
  created_at: string;
}

export interface FallbackPolicyStep {
  id: string;
  policy_id: string;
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
  tenant_id: string;
  name: string;
  priority: PolicyPriority;
  treat_unacked_as_failure: boolean;
  respect_quiet_hours: boolean;
  created_at: string;
  steps: FallbackPolicyStep[];
}

export interface ChannelTemplateVariant {
  subject?: string;
  body: string;
  provider_template_id?: string;
}

export interface NotificationTemplate {
  id: string;
  tenant_id: string;
  slug: string;
  name: string;
  channel_variants: Partial<Record<Channel, ChannelTemplateVariant>>;
  created_at: string;
}

export interface RecipientInfo {
  id?: string;
  email?: string;
  phone_sms?: string;
  phone_whatsapp?: string;
  timezone?: string;
  opt_outs?: Channel[];
}

export interface NotificationPayload {
  variables?: Record<string, string>;
  message_override?: Partial<Record<Channel, ChannelTemplateVariant>>;
}

export interface NotificationJob {
  id: string;
  tenant_id: string;
  idempotency_key: string | null;
  policy_id: string;
  template_id: string | null;
  recurring_schedule_id: string | null;
  recipient: RecipientInfo;
  payload: NotificationPayload;
  metadata: Record<string, unknown>;
  status: JobStatus;
  current_step_index: number;
  current_retry: number;
  delivered_channel: Channel | null;
  failure_reason: string | null;
  last_error: string | null;
  scheduled_at: string;
  next_retry_at: string | null;
  ack_deadline_at: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  expires_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeliveryAttempt {
  id: string;
  job_id: string;
  step_order: number;
  attempt_number: number;
  channel: Channel;
  provider_config_id: string | null;
  provider_name: string | null;
  provider_msg_id: string | null;
  status: AttemptStatus;
  error_class: FailureClass | null;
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

export interface RecurringSchedule {
  id: string;
  tenant_id: string;
  name: string;
  cron_expression: string;
  timezone: string;
  policy_id: string;
  template_id: string | null;
  recipient: RecipientInfo;
  payload: NotificationPayload;
  next_run_at: string;
  status: 'ACTIVE' | 'PAUSED' | 'COMPLETED';
  created_at: string;
}

export interface ProviderHealthRecord {
  provider_config_id: string;
  circuit_state: CircuitState;
  simulation_mode: SimulationMode;
  consecutive_failures: number;
  outcomes: boolean[];
  opened_at: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
  updated_at: string;
}

export type ApiKeyRole = 'ADMIN' | 'DEVELOPER' | 'VIEWER';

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

export interface AuthContext {
  tenantId: string;
  apiKeyId: string;
  role: ApiKeyRole;
}

export interface ProviderHealthStatus {
  provider_config_id: string;
  provider_name: string;
  channel: Channel;
  provider_mode: ProviderMode;
  configured: boolean;
  has_tenant_credentials?: boolean;
  circuit_state: CircuitState;
  simulation_mode: SimulationMode;
  consecutive_failures: number;
  recent_error_rate: number;
  recent_sample_count: number;
  opened_until: string | null;
  last_success_at: string | null;
  last_error_at: string | null;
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

export interface TenantInfo {
  id: string;
  name: string;
  webhook_url: string | null;
  created_at: string;
}

export interface OutboundWebhookDelivery {
  id: string;
  tenant_id: string;
  event_id: string;
  event_type: string;
  target_url: string;
  status: 'DELIVERED' | 'FAILED';
  http_status: number | null;
  attempt_count: number;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}
