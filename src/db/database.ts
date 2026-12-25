import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  Channel,
  DeliveryAttempt,
  DeliveryLog,
  FallbackPolicy,
  FallbackPolicyStep,
  JobStatus,
  NotificationJob,
  NotificationPayload,
  NotificationTemplate,
  PolicyPriority,
  ProviderConfig,
  RecipientInfo,
  RecurringSchedule,
} from '../types.ts';

export const DEFAULT_TENANT_ID = 'ten_default_pingu';

export class PinguDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string = ':memory:') {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
    this.seedDefaults();
  }

  public close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        api_key_hash TEXT NOT NULL UNIQUE,
        webhook_url TEXT,
        webhook_secret TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_configs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        channel TEXT NOT NULL,
        provider_name TEXT NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fallback_policies (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'NORMAL',
        treat_unacked_as_failure INTEGER NOT NULL DEFAULT 1,
        respect_quiet_hours INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fallback_policy_steps (
        id TEXT PRIMARY KEY,
        policy_id TEXT NOT NULL REFERENCES fallback_policies(id) ON DELETE CASCADE,
        step_order INTEGER NOT NULL,
        channel TEXT NOT NULL,
        provider_config_id TEXT NOT NULL REFERENCES provider_configs(id),
        max_retries INTEGER NOT NULL DEFAULT 2,
        base_delay_sec INTEGER NOT NULL DEFAULT 15,
        max_backoff_sec INTEGER NOT NULL DEFAULT 120,
        ack_timeout_sec INTEGER NOT NULL DEFAULT 90,
        UNIQUE(policy_id, step_order)
      );

      CREATE TABLE IF NOT EXISTS notification_templates (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        slug TEXT NOT NULL,
        name TEXT NOT NULL,
        channel_variants_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(tenant_id, slug)
      );

      CREATE TABLE IF NOT EXISTS recurring_schedules (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        name TEXT NOT NULL,
        cron_expression TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        policy_id TEXT NOT NULL REFERENCES fallback_policies(id),
        template_id TEXT REFERENCES notification_templates(id),
        recipient_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        next_run_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notification_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL REFERENCES tenants(id),
        idempotency_key TEXT,
        policy_id TEXT NOT NULL REFERENCES fallback_policies(id),
        template_id TEXT REFERENCES notification_templates(id),
        recurring_schedule_id TEXT REFERENCES recurring_schedules(id),
        recipient_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        current_step_index INTEGER NOT NULL DEFAULT 0,
        current_retry INTEGER NOT NULL DEFAULT 0,
        delivered_channel TEXT,
        failure_reason TEXT,
        scheduled_at TEXT NOT NULL,
        expires_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_idempotency
        ON notification_jobs(tenant_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_jobs_scheduler
        ON notification_jobs(status, scheduled_at);

      CREATE TABLE IF NOT EXISTS delivery_attempts (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES notification_jobs(id) ON DELETE CASCADE,
        step_order INTEGER NOT NULL,
        attempt_number INTEGER NOT NULL,
        channel TEXT NOT NULL,
        provider_config_id TEXT REFERENCES provider_configs(id),
        provider_name TEXT,
        provider_msg_id TEXT,
        status TEXT NOT NULL,
        error_class TEXT,
        error_code TEXT,
        error_message TEXT,
        latency_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attempts_provider_msg
        ON delivery_attempts(provider_msg_id)
        WHERE provider_msg_id IS NOT NULL;

      CREATE INDEX IF NOT EXISTS idx_attempts_job
        ON delivery_attempts(job_id, created_at);

      CREATE TABLE IF NOT EXISTS delivery_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES notification_jobs(id) ON DELETE CASCADE,
        attempt_id TEXT REFERENCES delivery_attempts(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        channel TEXT,
        details_json TEXT NOT NULL DEFAULT '{}',
        occurred_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_job
        ON delivery_logs(job_id, id);

      CREATE INDEX IF NOT EXISTS idx_logs_occurred
        ON delivery_logs(occurred_at DESC);
    `);
  }

  private seedDefaults(): void {
    const existing = this.db
      .prepare('SELECT id FROM tenants WHERE id = ?')
      .get(DEFAULT_TENANT_ID) as { id: string } | undefined;

    if (existing) {
      return;
    }

    const now = new Date().toISOString();
    const apiKeyHash = crypto.createHash('sha256').update('pingu_dev_key').digest('hex');

    this.db
      .prepare(
        `INSERT INTO tenants (id, name, api_key_hash, webhook_url, webhook_secret, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(DEFAULT_TENANT_ID, 'PINGU Demo Organization', apiKeyHash, null, 'pingu_whsec_demo', now);

    const providers: Array<[string, Channel, string]> = [
      ['prv_meta_wa', 'whatsapp', 'meta_wa'],
      ['prv_twilio_sms', 'sms', 'twilio'],
      ['prv_aws_ses', 'email', 'aws_ses'],
    ];

    const insertProvider = this.db.prepare(
      `INSERT INTO provider_configs (id, tenant_id, channel, provider_name, is_active, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`
    );
    for (const [id, channel, name] of providers) {
      insertProvider.run(id, DEFAULT_TENANT_ID, channel, name, now);
    }

    // Seed 3 realistic fallback policies matching the PINGU Problem Statement
    const policies: Array<{
      id: string;
      name: string;
      priority: PolicyPriority;
      unackedIsFail: number;
      quietHours: number;
      steps: Array<[string, number, Channel, string, number, number, number, number]>;
    }> = [
      {
        id: 'pol_emergency_alert',
        name: 'Emergency Announcement (WA -> SMS -> Email)',
        priority: 'CRITICAL',
        unackedIsFail: 1,
        quietHours: 0,
        steps: [
          ['stp_em_0', 0, 'whatsapp', 'prv_meta_wa', 1, 1, 4, 8],
          ['stp_em_1', 1, 'sms', 'prv_twilio_sms', 1, 1, 4, 8],
          ['stp_em_2', 2, 'email', 'prv_aws_ses', 2, 1, 6, 12],
        ],
      },
      {
        id: 'pol_payment_alert',
        name: 'Payment Alert (WhatsApp -> SMS -> Email)',
        priority: 'HIGH',
        unackedIsFail: 1,
        quietHours: 0,
        steps: [
          ['stp_pay_0', 0, 'whatsapp', 'prv_meta_wa', 1, 2, 8, 12],
          ['stp_pay_1', 1, 'sms', 'prv_twilio_sms', 2, 2, 10, 15],
          ['stp_pay_2', 2, 'email', 'prv_aws_ses', 2, 2, 15, 20],
        ],
      },
      {
        id: 'pol_appointment_reminder',
        name: 'Appointment Reminder (Email -> SMS -> WhatsApp)',
        priority: 'NORMAL',
        unackedIsFail: 1,
        quietHours: 1,
        steps: [
          ['stp_apt_0', 0, 'email', 'prv_aws_ses', 2, 2, 10, 20],
          ['stp_apt_1', 1, 'sms', 'prv_twilio_sms', 2, 2, 10, 15],
          ['stp_apt_2', 2, 'whatsapp', 'prv_meta_wa', 1, 2, 8, 12],
        ],
      },
    ];

    const insertPolicy = this.db.prepare(
      `INSERT INTO fallback_policies (id, tenant_id, name, priority, treat_unacked_as_failure, respect_quiet_hours, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    const insertStep = this.db.prepare(
      `INSERT INTO fallback_policy_steps
       (id, policy_id, step_order, channel, provider_config_id, max_retries, base_delay_sec, max_backoff_sec, ack_timeout_sec)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const pol of policies) {
      insertPolicy.run(pol.id, DEFAULT_TENANT_ID, pol.name, pol.priority, pol.unackedIsFail, pol.quietHours, now);
      for (const s of pol.steps) {
        insertStep.run(s[0], pol.id, s[1], s[2], s[3], s[4], s[5], s[6], s[7]);
      }
    }

    const templates: Array<{
      id: string;
      slug: string;
      name: string;
      variants: NotificationTemplate['channel_variants'];
    }> = [
      {
        id: 'tpl_payment_alert',
        slug: 'payment_alert',
        name: 'Payment Due / Failed Alert',
        variants: {
          whatsapp: {
            provider_template_id: 'wa_payment_alert_v1',
            body: 'Hi {{customer_name}}, your payment of {{amount}} (Ref: {{reference}}) is due on {{due_date}}.',
          },
          sms: {
            body: 'PINGU Alert: Hi {{customer_name}}, payment of {{amount}} (Ref {{reference}}) is due {{due_date}}.',
          },
          email: {
            subject: 'Action Required: Payment Alert for {{reference}}',
            body: 'Hello {{customer_name}},\n\nThis is a reminder regarding your payment of {{amount}} (Reference: {{reference}}) due on {{due_date}}.\n\nRegards,\nPINGU Billing',
          },
        },
      },
      {
        id: 'tpl_appointment_reminder',
        slug: 'appointment_reminder',
        name: 'Appointment Reminder',
        variants: {
          email: {
            subject: 'Appointment Reminder: {{event_name}} on {{date_time}}',
            body: 'Hi {{customer_name}},\n\nYour appointment for {{event_name}} is scheduled at {{date_time}} ({{location}}).',
          },
          sms: {
            body: 'Reminder: {{customer_name}}, {{event_name}} at {{date_time}} ({{location}}).',
          },
          whatsapp: {
            provider_template_id: 'wa_appt_reminder_v1',
            body: 'Hi {{customer_name}}, reminder for your {{event_name}} on {{date_time}} at {{location}}.',
          },
        },
      },
      {
        id: 'tpl_emergency_notice',
        slug: 'emergency_announcement',
        name: 'Emergency Announcement',
        variants: {
          whatsapp: {
            provider_template_id: 'wa_emergency_v1',
            body: 'URGENT NOTICE: {{headline}} — {{details}}',
          },
          sms: {
            body: 'URGENT: {{headline}}. {{details}}',
          },
          email: {
            subject: '[URGENT] {{headline}}',
            body: 'Emergency Announcement for {{customer_name}}:\n\n{{headline}}\n{{details}}',
          },
        },
      },
    ];

    const insertTpl = this.db.prepare(
      `INSERT INTO notification_templates (id, tenant_id, slug, name, channel_variants_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const tpl of templates) {
      insertTpl.run(tpl.id, DEFAULT_TENANT_ID, tpl.slug, tpl.name, JSON.stringify(tpl.variants), now);
    }
  }

  public getTenant(tenantId: string = DEFAULT_TENANT_ID) {
    return this.db
      .prepare('SELECT id, name, webhook_url, webhook_secret, created_at FROM tenants WHERE id = ?')
      .get(tenantId) as
      | { id: string; name: string; webhook_url: string | null; webhook_secret: string | null; created_at: string }
      | undefined;
  }

  public listProviders(tenantId: string = DEFAULT_TENANT_ID): ProviderConfig[] {
    const rows = this.db
      .prepare('SELECT id, tenant_id, channel, provider_name, is_active, created_at FROM provider_configs WHERE tenant_id = ?')
      .all(tenantId) as Array<{
      id: string;
      tenant_id: string;
      channel: Channel;
      provider_name: string;
      is_active: number;
      created_at: string;
    }>;
    return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
  }

  public listPolicies(tenantId: string = DEFAULT_TENANT_ID): FallbackPolicy[] {
    const policyRows = this.db
      .prepare('SELECT * FROM fallback_policies WHERE tenant_id = ? ORDER BY created_at ASC')
      .all(tenantId) as Array<{
      id: string;
      tenant_id: string;
      name: string;
      priority: PolicyPriority;
      treat_unacked_as_failure: number;
      respect_quiet_hours: number;
      created_at: string;
    }>;

    return policyRows.map((p) => ({
      id: p.id,
      tenant_id: p.tenant_id,
      name: p.name,
      priority: p.priority,
      treat_unacked_as_failure: Boolean(p.treat_unacked_as_failure),
      respect_quiet_hours: Boolean(p.respect_quiet_hours),
      created_at: p.created_at,
      steps: this.getPolicySteps(p.id),
    }));
  }

  public getPolicy(policyId: string): FallbackPolicy | undefined {
    const p = this.db
      .prepare('SELECT * FROM fallback_policies WHERE id = ?')
      .get(policyId) as
      | {
          id: string;
          tenant_id: string;
          name: string;
          priority: PolicyPriority;
          treat_unacked_as_failure: number;
          respect_quiet_hours: number;
          created_at: string;
        }
      | undefined;
    if (!p) return undefined;

    return {
      id: p.id,
      tenant_id: p.tenant_id,
      name: p.name,
      priority: p.priority,
      treat_unacked_as_failure: Boolean(p.treat_unacked_as_failure),
      respect_quiet_hours: Boolean(p.respect_quiet_hours),
      created_at: p.created_at,
      steps: this.getPolicySteps(p.id),
    };
  }

  private getPolicySteps(policyId: string): FallbackPolicyStep[] {
    return this.db
      .prepare(
        `SELECT s.*, pc.provider_name
         FROM fallback_policy_steps s
         JOIN provider_configs pc ON pc.id = s.provider_config_id
         WHERE s.policy_id = ?
         ORDER BY s.step_order ASC`
      )
      .all(policyId) as unknown as FallbackPolicyStep[];
  }

  public createPolicy(input: {
    tenant_id?: string;
    name: string;
    priority: PolicyPriority;
    treat_unacked_as_failure: boolean;
    respect_quiet_hours: boolean;
    steps: Array<{
      channel: Channel;
      provider_config_id?: string;
      max_retries: number;
      base_delay_sec: number;
      max_backoff_sec: number;
      ack_timeout_sec: number;
    }>;
  }): FallbackPolicy {
    const tenantId = input.tenant_id ?? DEFAULT_TENANT_ID;
    const policyId = `pol_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const providers = this.listProviders(tenantId);

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO fallback_policies (id, tenant_id, name, priority, treat_unacked_as_failure, respect_quiet_hours, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          policyId,
          tenantId,
          input.name,
          input.priority,
          input.treat_unacked_as_failure ? 1 : 0,
          input.respect_quiet_hours ? 1 : 0,
          now
        );

      const insertStep = this.db.prepare(
        `INSERT INTO fallback_policy_steps
         (id, policy_id, step_order, channel, provider_config_id, max_retries, base_delay_sec, max_backoff_sec, ack_timeout_sec)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );

      input.steps.forEach((step, idx) => {
        const providerId =
          step.provider_config_id ??
          providers.find((p) => p.channel === step.channel)?.id;
        if (!providerId) {
          throw new Error(`No provider configured for channel ${step.channel}`);
        }
        insertStep.run(
          `stp_${crypto.randomBytes(6).toString('hex')}`,
          policyId,
          idx,
          step.channel,
          providerId,
          step.max_retries,
          step.base_delay_sec,
          step.max_backoff_sec,
          step.ack_timeout_sec
        );
      });

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getPolicy(policyId)!;
  }

  public listTemplates(tenantId: string = DEFAULT_TENANT_ID): NotificationTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM notification_templates WHERE tenant_id = ? ORDER BY created_at ASC')
      .all(tenantId) as Array<{
      id: string;
      tenant_id: string;
      slug: string;
      name: string;
      channel_variants_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      tenant_id: r.tenant_id,
      slug: r.slug,
      name: r.name,
      channel_variants: JSON.parse(r.channel_variants_json),
      created_at: r.created_at,
    }));
  }

  public getTemplate(templateId: string): NotificationTemplate | undefined {
    const r = this.db
      .prepare('SELECT * FROM notification_templates WHERE id = ?')
      .get(templateId) as
      | {
          id: string;
          tenant_id: string;
          slug: string;
          name: string;
          channel_variants_json: string;
          created_at: string;
        }
      | undefined;
    if (!r) return undefined;
    return {
      id: r.id,
      tenant_id: r.tenant_id,
      slug: r.slug,
      name: r.name,
      channel_variants: JSON.parse(r.channel_variants_json),
      created_at: r.created_at,
    };
  }

  public createTemplate(input: {
    tenant_id?: string;
    slug: string;
    name: string;
    channel_variants: NotificationTemplate['channel_variants'];
  }): NotificationTemplate {
    const id = `tpl_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();
    const tenantId = input.tenant_id ?? DEFAULT_TENANT_ID;
    this.db
      .prepare(
        `INSERT INTO notification_templates (id, tenant_id, slug, name, channel_variants_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, tenantId, input.slug, input.name, JSON.stringify(input.channel_variants), now);
    return this.getTemplate(id)!;
  }

  public getJobByIdempotency(tenantId: string, key: string): NotificationJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM notification_jobs WHERE tenant_id = ? AND idempotency_key = ?')
      .get(tenantId, key) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : undefined;
  }

  public getJob(jobId: string): NotificationJob | undefined {
    const row = this.db
      .prepare('SELECT * FROM notification_jobs WHERE id = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? this.mapJob(row) : undefined;
  }

  public listJobs(filters?: {
    status?: JobStatus;
    channel?: Channel;
    limit?: number;
  }): NotificationJob[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    if (filters?.channel) {
      clauses.push('delivered_channel = ?');
      params.push(filters.channel);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 50, 1), 200);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM notification_jobs ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  public insertJob(job: NotificationJob): void {
    this.db
      .prepare(
        `INSERT INTO notification_jobs (
          id, tenant_id, idempotency_key, policy_id, template_id, recurring_schedule_id,
          recipient_json, payload_json, metadata_json, status, current_step_index,
          current_retry, delivered_channel, failure_reason, scheduled_at, expires_at,
          completed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        job.id,
        job.tenant_id,
        job.idempotency_key,
        job.policy_id,
        job.template_id,
        job.recurring_schedule_id,
        JSON.stringify(job.recipient),
        JSON.stringify(job.payload),
        JSON.stringify(job.metadata),
        job.status,
        job.current_step_index,
        job.current_retry,
        job.delivered_channel,
        job.failure_reason,
        job.scheduled_at,
        job.expires_at,
        job.completed_at,
        job.created_at
      );
  }

  public updateJobState(
    jobId: string,
    patch: Partial<
      Pick<
        NotificationJob,
        | 'status'
        | 'current_step_index'
        | 'current_retry'
        | 'delivered_channel'
        | 'failure_reason'
        | 'scheduled_at'
        | 'completed_at'
      >
    >
  ): void {
    const fields: string[] = [];
    const values: Array<string | number | null> = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        fields.push(`${k} = ?`);
        values.push(v as string | number | null);
      }
    }
    if (fields.length === 0) return;
    values.push(jobId);
    this.db.prepare(`UPDATE notification_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  public findDueScheduledJobs(nowIso: string, limit: number = 25): NotificationJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE status = 'SCHEDULED' AND scheduled_at <= ?
         ORDER BY scheduled_at ASC
         LIMIT ?`
      )
      .all(nowIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  public insertAttempt(attempt: DeliveryAttempt): void {
    this.db
      .prepare(
        `INSERT INTO delivery_attempts (
          id, job_id, step_order, attempt_number, channel, provider_config_id,
          provider_name, provider_msg_id, status, error_class, error_code,
          error_message, latency_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        attempt.id,
        attempt.job_id,
        attempt.step_order,
        attempt.attempt_number,
        attempt.channel,
        attempt.provider_config_id,
        attempt.provider_name,
        attempt.provider_msg_id,
        attempt.status,
        attempt.error_class,
        attempt.error_code,
        attempt.error_message,
        attempt.latency_ms,
        attempt.created_at,
        attempt.updated_at
      );
  }

  public updateAttempt(
    attemptId: string,
    patch: Partial<
      Pick<
        DeliveryAttempt,
        'status' | 'error_class' | 'error_code' | 'error_message' | 'provider_msg_id' | 'updated_at'
      >
    >
  ): void {
    const fields: string[] = [];
    const values: Array<string | null> = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        fields.push(`${k} = ?`);
        values.push(v as string | null);
      }
    }
    if (fields.length === 0) return;
    values.push(attemptId);
    this.db.prepare(`UPDATE delivery_attempts SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  public getAttempt(attemptId: string): DeliveryAttempt | undefined {
    return this.db
      .prepare('SELECT * FROM delivery_attempts WHERE id = ?')
      .get(attemptId) as DeliveryAttempt | undefined;
  }

  public getAttemptByProviderMsgId(providerMsgId: string): DeliveryAttempt | undefined {
    return this.db
      .prepare('SELECT * FROM delivery_attempts WHERE provider_msg_id = ?')
      .get(providerMsgId) as DeliveryAttempt | undefined;
  }

  public listAttemptsForJob(jobId: string): DeliveryAttempt[] {
    return this.db
      .prepare('SELECT * FROM delivery_attempts WHERE job_id = ? ORDER BY created_at ASC')
      .all(jobId) as unknown as DeliveryAttempt[];
  }

  public appendLog(entry: {
    job_id: string;
    attempt_id?: string | null;
    event_type: string;
    channel?: Channel | null;
    details?: Record<string, unknown>;
    occurred_at?: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO delivery_logs (job_id, attempt_id, event_type, channel, details_json, occurred_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.job_id,
        entry.attempt_id ?? null,
        entry.event_type,
        entry.channel ?? null,
        JSON.stringify(entry.details ?? {}),
        entry.occurred_at ?? new Date().toISOString()
      );
  }

  public listLogsForJob(jobId: string): DeliveryLog[] {
    const rows = this.db
      .prepare('SELECT * FROM delivery_logs WHERE job_id = ? ORDER BY id ASC')
      .all(jobId) as Array<{
      id: number;
      job_id: string;
      attempt_id: string | null;
      event_type: string;
      channel: Channel | null;
      details_json: string;
      occurred_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      job_id: r.job_id,
      attempt_id: r.attempt_id,
      event_type: r.event_type,
      channel: r.channel,
      details: JSON.parse(r.details_json),
      occurred_at: r.occurred_at,
    }));
  }

  public queryLogs(filters?: {
    event_type?: string;
    channel?: Channel;
    job_id?: string;
    limit?: number;
  }): DeliveryLog[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.event_type) {
      clauses.push('event_type = ?');
      params.push(filters.event_type);
    }
    if (filters?.channel) {
      clauses.push('channel = ?');
      params.push(filters.channel);
    }
    if (filters?.job_id) {
      clauses.push('job_id = ?');
      params.push(filters.job_id);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 300);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM delivery_logs ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<{
      id: number;
      job_id: string;
      attempt_id: string | null;
      event_type: string;
      channel: Channel | null;
      details_json: string;
      occurred_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      job_id: r.job_id,
      attempt_id: r.attempt_id,
      event_type: r.event_type,
      channel: r.channel,
      details: JSON.parse(r.details_json),
      occurred_at: r.occurred_at,
    }));
  }

  public insertRecurringSchedule(schedule: RecurringSchedule): void {
    this.db
      .prepare(
        `INSERT INTO recurring_schedules
         (id, tenant_id, name, cron_expression, timezone, policy_id, template_id, recipient_json, payload_json, next_run_at, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        schedule.id,
        schedule.tenant_id,
        schedule.name,
        schedule.cron_expression,
        schedule.timezone,
        schedule.policy_id,
        schedule.template_id,
        JSON.stringify(schedule.recipient),
        JSON.stringify(schedule.payload),
        schedule.next_run_at,
        schedule.status,
        schedule.created_at
      );
  }

  public listRecurringSchedules(tenantId: string = DEFAULT_TENANT_ID): RecurringSchedule[] {
    const rows = this.db
      .prepare('SELECT * FROM recurring_schedules WHERE tenant_id = ? ORDER BY created_at DESC')
      .all(tenantId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSchedule(r));
  }

  public getRecurringSchedule(scheduleId: string): RecurringSchedule | undefined {
    const row = this.db
      .prepare('SELECT * FROM recurring_schedules WHERE id = ?')
      .get(scheduleId) as Record<string, unknown> | undefined;
    return row ? this.mapSchedule(row) : undefined;
  }

  public findDueRecurringSchedules(nowIso: string): RecurringSchedule[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM recurring_schedules WHERE status = 'ACTIVE' AND next_run_at <= ? ORDER BY next_run_at ASC`
      )
      .all(nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSchedule(r));
  }

  public updateRecurringSchedule(
    scheduleId: string,
    patch: Partial<Pick<RecurringSchedule, 'status' | 'next_run_at'>>
  ): void {
    const fields: string[] = [];
    const values: Array<string> = [];
    if (patch.status !== undefined) {
      fields.push('status = ?');
      values.push(patch.status);
    }
    if (patch.next_run_at !== undefined) {
      fields.push('next_run_at = ?');
      values.push(patch.next_run_at);
    }
    if (fields.length === 0) return;
    values.push(scheduleId);
    this.db.prepare(`UPDATE recurring_schedules SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  public getAnalyticsSummary() {
    const statusRows = this.db
      .prepare('SELECT status, COUNT(*) as count FROM notification_jobs GROUP BY status')
      .all() as Array<{ status: JobStatus; count: number }>;

    const byStatus: Record<string, number> = {};
    let totalJobs = 0;
    for (const r of statusRows) {
      byStatus[r.status] = r.count;
      totalJobs += r.count;
    }

    const channelRows = this.db
      .prepare(
        `SELECT delivered_channel, COUNT(*) as count
         FROM notification_jobs
         WHERE status = 'DELIVERED' AND delivered_channel IS NOT NULL
         GROUP BY delivered_channel`
      )
      .all() as Array<{ delivered_channel: Channel; count: number }>;

    const deliveredByChannel: Record<Channel, number> = {
      whatsapp: 0,
      sms: 0,
      email: 0,
    };
    for (const r of channelRows) {
      deliveredByChannel[r.delivered_channel] = r.count;
    }

    const fallbackRescued = (
      this.db
        .prepare(
          `SELECT COUNT(*) as count
           FROM notification_jobs
           WHERE status = 'DELIVERED' AND current_step_index > 0`
        )
        .get() as { count: number }
    ).count;

    const deliveredCount = byStatus['DELIVERED'] ?? 0;
    const failedCount = (byStatus['FAILED'] ?? 0) + (byStatus['EXPIRED'] ?? 0);
    const terminalCount = deliveredCount + failedCount;

    const deliveryRate = terminalCount > 0 ? Number(((deliveredCount / terminalCount) * 100).toFixed(2)) : 100;
    const fallbackRecoveryRate =
      deliveredCount > 0 ? Number(((fallbackRescued / deliveredCount) * 100).toFixed(2)) : 0;

    return {
      total_jobs: totalJobs,
      by_status: byStatus,
      delivered_count: deliveredCount,
      failed_count: failedCount,
      fallback_rescued_count: fallbackRescued,
      delivery_success_rate_pct: deliveryRate,
      fallback_recovery_rate_pct: fallbackRecoveryRate,
      delivered_by_channel: deliveredByChannel,
    };
  }

  private mapJob(r: Record<string, unknown>): NotificationJob {
    return {
      id: r['id'] as string,
      tenant_id: r['tenant_id'] as string,
      idempotency_key: (r['idempotency_key'] as string | null) ?? null,
      policy_id: r['policy_id'] as string,
      template_id: (r['template_id'] as string | null) ?? null,
      recurring_schedule_id: (r['recurring_schedule_id'] as string | null) ?? null,
      recipient: JSON.parse(r['recipient_json'] as string) as RecipientInfo,
      payload: JSON.parse(r['payload_json'] as string) as NotificationPayload,
      metadata: JSON.parse((r['metadata_json'] as string) || '{}') as Record<string, unknown>,
      status: r['status'] as JobStatus,
      current_step_index: r['current_step_index'] as number,
      current_retry: r['current_retry'] as number,
      delivered_channel: (r['delivered_channel'] as Channel | null) ?? null,
      failure_reason: (r['failure_reason'] as string | null) ?? null,
      scheduled_at: r['scheduled_at'] as string,
      expires_at: (r['expires_at'] as string | null) ?? null,
      completed_at: (r['completed_at'] as string | null) ?? null,
      created_at: r['created_at'] as string,
    };
  }

  private mapSchedule(r: Record<string, unknown>): RecurringSchedule {
    return {
      id: r['id'] as string,
      tenant_id: r['tenant_id'] as string,
      name: r['name'] as string,
      cron_expression: r['cron_expression'] as string,
      timezone: r['timezone'] as string,
      policy_id: r['policy_id'] as string,
      template_id: (r['template_id'] as string | null) ?? null,
      recipient: JSON.parse(r['recipient_json'] as string) as RecipientInfo,
      payload: JSON.parse(r['payload_json'] as string) as NotificationPayload,
      next_run_at: r['next_run_at'] as string,
      status: r['status'] as 'ACTIVE' | 'PAUSED' | 'COMPLETED',
      created_at: r['created_at'] as string,
    };
  }
}
