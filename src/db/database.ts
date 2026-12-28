import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { decryptSecretJson, encryptSecretJson } from '../api/cryptoVault.ts';
import type {
  ApiKeyRecord,
  ApiKeyRole,
  Channel,
  CircuitState,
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
  ProviderHealthRecord,
  RecipientInfo,
  RecurringSchedule,
  SimulationMode,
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

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_health (
        provider_config_id TEXT PRIMARY KEY REFERENCES provider_configs(id) ON DELETE CASCADE,
        circuit_state TEXT NOT NULL DEFAULT 'CLOSED',
        simulation_mode TEXT NOT NULL DEFAULT 'NORMAL',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        outcomes_json TEXT NOT NULL DEFAULT '[]',
        opened_at TEXT,
        last_success_at TEXT,
        last_error_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS webhook_events (
        id TEXT PRIMARY KEY,
        provider_name TEXT NOT NULL,
        external_event_id TEXT NOT NULL,
        provider_msg_id TEXT,
        payload_hash TEXT NOT NULL,
        received_at TEXT NOT NULL,
        UNIQUE(provider_name, external_event_id)
      );
    `);

    this.applyAdditiveMigrations();
  }

  private applyAdditiveMigrations(): void {
    const applied = new Set(
      (
        this.db.prepare('SELECT version FROM schema_migrations').all() as Array<{
          version: number;
        }>
      ).map((r) => r.version)
    );

    if (!applied.has(1)) {
      const cols = new Set(
        (
          this.db.prepare('PRAGMA table_info(notification_jobs)').all() as Array<{ name: string }>
        ).map((c) => c.name)
      );
      this.db.exec('BEGIN');
      try {
        if (!cols.has('next_retry_at')) {
          this.db.exec('ALTER TABLE notification_jobs ADD COLUMN next_retry_at TEXT;');
        }
        if (!cols.has('ack_deadline_at')) {
          this.db.exec('ALTER TABLE notification_jobs ADD COLUMN ack_deadline_at TEXT;');
        }
        if (!cols.has('last_error')) {
          this.db.exec('ALTER TABLE notification_jobs ADD COLUMN last_error TEXT;');
        }
        if (!cols.has('updated_at')) {
          this.db.exec("ALTER TABLE notification_jobs ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';");
          this.db.exec("UPDATE notification_jobs SET updated_at = created_at WHERE updated_at = '';");
        }
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_jobs_retry ON notification_jobs(status, next_retry_at);'
        );
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_jobs_ack ON notification_jobs(status, ack_deadline_at);'
        );
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(1, 'durable_deadlines_and_provider_health', new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    if (!applied.has(2)) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS api_keys (
            id TEXT PRIMARY KEY,
            tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            key_prefix TEXT NOT NULL,
            key_hash TEXT NOT NULL UNIQUE,
            role TEXT NOT NULL DEFAULT 'ADMIN',
            is_active INTEGER NOT NULL DEFAULT 1,
            last_used_at TEXT,
            expires_at TEXT,
            created_at TEXT NOT NULL,
            revoked_at TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_api_keys_tenant ON api_keys(tenant_id, is_active);
        `);
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(2, 'api_keys_and_rbac', new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    if (!applied.has(3)) {
      const cols = new Set(
        (
          this.db.prepare('PRAGMA table_info(notification_jobs)').all() as Array<{ name: string }>
        ).map((c) => c.name)
      );
      this.db.exec('BEGIN');
      try {
        if (!cols.has('lease_owner')) {
          this.db.exec('ALTER TABLE notification_jobs ADD COLUMN lease_owner TEXT;');
        }
        if (!cols.has('lease_expires_at')) {
          this.db.exec('ALTER TABLE notification_jobs ADD COLUMN lease_expires_at TEXT;');
        }
        this.db.exec(
          'CREATE INDEX IF NOT EXISTS idx_jobs_lease ON notification_jobs(status, lease_expires_at);'
        );
        this.db.exec(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_unique_step
           ON delivery_attempts(job_id, step_order, attempt_number);`
        );
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(3, 'persistent_leases_and_attempt_dedupe', new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }

    if (!applied.has(4)) {
      const cols = new Set(
        (
          this.db.prepare('PRAGMA table_info(provider_configs)').all() as Array<{ name: string }>
        ).map((c) => c.name)
      );
      this.db.exec('BEGIN');
      try {
        if (!cols.has('credentials_enc')) {
          this.db.exec('ALTER TABLE provider_configs ADD COLUMN credentials_enc TEXT;');
        }
        if (!cols.has('credentials_updated_at')) {
          this.db.exec('ALTER TABLE provider_configs ADD COLUMN credentials_updated_at TEXT;');
        }
        this.db
          .prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(4, 'encrypted_provider_credentials', new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  private seedDefaults(): void {
    const existing = this.db
      .prepare('SELECT id FROM tenants WHERE id = ?')
      .get(DEFAULT_TENANT_ID) as { id: string } | undefined;

    if (!existing) {
      const now = new Date().toISOString();
      const apiKeyHash = crypto.createHash('sha256').update('pingu_dev_key').digest('hex');

      this.db
        .prepare(
          `INSERT INTO tenants (id, name, api_key_hash, webhook_url, webhook_secret, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(DEFAULT_TENANT_ID, 'PINGU Demo Organization', apiKeyHash, null, 'pingu_whsec_demo', now);
    }

    const existingKey = this.db
      .prepare('SELECT id FROM api_keys WHERE tenant_id = ? LIMIT 1')
      .get(DEFAULT_TENANT_ID) as { id: string } | undefined;
    if (!existingKey) {
      const now = new Date().toISOString();
      const devHash = crypto.createHash('sha256').update('pingu_dev_key').digest('hex');
      this.db
        .prepare(
          `INSERT INTO api_keys (id, tenant_id, name, key_prefix, key_hash, role, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
        )
        .run('key_default_dev', DEFAULT_TENANT_ID, 'Default Dev Admin Key', 'pingu_de', devHash, 'ADMIN', now);
    }

    if (existing) {
      return;
    }

    const now = new Date().toISOString();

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
      {
        id: 'pol_sim_email_sms_wa',
        name: 'Standard Escalation (Email -> SMS -> WhatsApp)',
        priority: 'HIGH',
        unackedIsFail: 1,
        quietHours: 0,
        steps: [
          ['stp_sim_0', 0, 'email', 'prv_aws_ses', 1, 1, 2, 2],
          ['stp_sim_1', 1, 'sms', 'prv_twilio_sms', 1, 1, 2, 2],
          ['stp_sim_2', 2, 'whatsapp', 'prv_meta_wa', 1, 1, 2, 2],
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
      .prepare(
        'SELECT id, tenant_id, channel, provider_name, is_active, credentials_enc, created_at FROM provider_configs WHERE tenant_id = ?'
      )
      .all(tenantId) as Array<{
      id: string;
      tenant_id: string;
      channel: Channel;
      provider_name: string;
      is_active: number;
      credentials_enc: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      tenant_id: r.tenant_id,
      channel: r.channel,
      provider_name: r.provider_name,
      is_active: Boolean(r.is_active),
      has_tenant_credentials: Boolean(r.credentials_enc),
      created_at: r.created_at,
    }));
  }

  public setProviderCredentials(
    tenantId: string,
    providerConfigId: string,
    credentials: Record<string, string>
  ): boolean {
    const encrypted = encryptSecretJson(credentials);
    const res = this.db
      .prepare(
        `UPDATE provider_configs
         SET credentials_enc = ?, credentials_updated_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
      .run(encrypted, new Date().toISOString(), providerConfigId, tenantId);
    return Number(res.changes) > 0;
  }

  public clearProviderCredentials(tenantId: string, providerConfigId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE provider_configs
         SET credentials_enc = NULL, credentials_updated_at = NULL
         WHERE id = ? AND tenant_id = ?`
      )
      .run(providerConfigId, tenantId);
    return Number(res.changes) > 0;
  }

  public getDecryptedProviderCredentials(
    tenantId: string,
    channel: Channel
  ): Record<string, string> | null {
    const row = this.db
      .prepare(
        `SELECT credentials_enc FROM provider_configs
         WHERE tenant_id = ? AND channel = ? AND credentials_enc IS NOT NULL
         LIMIT 1`
      )
      .get(tenantId, channel) as { credentials_enc: string } | undefined;
    if (!row?.credentials_enc) return null;
    try {
      return decryptSecretJson(row.credentials_enc);
    } catch {
      return null;
    }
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

  public updatePolicy(
    policyId: string,
    tenantId: string,
    input: {
      name?: string;
      priority?: PolicyPriority;
      treat_unacked_as_failure?: boolean;
      respect_quiet_hours?: boolean;
      steps?: Array<{
        channel: Channel;
        provider_config_id?: string;
        max_retries: number;
        base_delay_sec: number;
        max_backoff_sec: number;
        ack_timeout_sec: number;
      }>;
    }
  ): FallbackPolicy | null {
    const existing = this.getPolicy(policyId);
    if (!existing || existing.tenant_id !== tenantId) return null;
    const providers = this.listProviders(tenantId);

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE fallback_policies
           SET name = ?, priority = ?, treat_unacked_as_failure = ?, respect_quiet_hours = ?
           WHERE id = ? AND tenant_id = ?`
        )
        .run(
          input.name ?? existing.name,
          input.priority ?? existing.priority,
          (input.treat_unacked_as_failure ?? existing.treat_unacked_as_failure) ? 1 : 0,
          (input.respect_quiet_hours ?? existing.respect_quiet_hours) ? 1 : 0,
          policyId,
          tenantId
        );

      if (input.steps && input.steps.length > 0) {
        this.db.prepare('DELETE FROM fallback_policy_steps WHERE policy_id = ?').run(policyId);
        const insertStep = this.db.prepare(
          `INSERT INTO fallback_policy_steps
           (id, policy_id, step_order, channel, provider_config_id, max_retries, base_delay_sec, max_backoff_sec, ack_timeout_sec)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        input.steps.forEach((step, idx) => {
          const providerId =
            step.provider_config_id ?? providers.find((p) => p.channel === step.channel)?.id;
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
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getPolicy(policyId)!;
  }

  public deletePolicy(policyId: string, tenantId: string): { deleted: boolean; inUse?: boolean } {
    const existing = this.getPolicy(policyId);
    if (!existing || existing.tenant_id !== tenantId) return { deleted: false };
    const refs = (
      this.db
        .prepare('SELECT COUNT(*) as count FROM notification_jobs WHERE policy_id = ?')
        .get(policyId) as { count: number }
    ).count;
    const schedRefs = (
      this.db
        .prepare('SELECT COUNT(*) as count FROM recurring_schedules WHERE policy_id = ?')
        .get(policyId) as { count: number }
    ).count;
    if (refs > 0 || schedRefs > 0) {
      return { deleted: false, inUse: true };
    }
    this.db.prepare('DELETE FROM fallback_policies WHERE id = ? AND tenant_id = ?').run(policyId, tenantId);
    return { deleted: true };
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
    try {
      this.db
        .prepare(
          `INSERT INTO notification_templates (id, tenant_id, slug, name, channel_variants_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(id, tenantId, input.slug, input.name, JSON.stringify(input.channel_variants), now);
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint')) {
        const conflict = new Error(`Template slug "${input.slug}" already exists`);
        (conflict as Error & { code: string; statusCode: number }).code = 'STATE_CONFLICT';
        (conflict as Error & { code: string; statusCode: number }).statusCode = 409;
        throw conflict;
      }
      throw err;
    }
    return this.getTemplate(id)!;
  }

  public updateTemplate(
    templateId: string,
    tenantId: string,
    input: {
      name?: string;
      slug?: string;
      channel_variants?: NotificationTemplate['channel_variants'];
    }
  ): NotificationTemplate | null {
    const existing = this.getTemplate(templateId);
    if (!existing || existing.tenant_id !== tenantId) return null;
    try {
      this.db
        .prepare(
          `UPDATE notification_templates
           SET name = ?, slug = ?, channel_variants_json = ?
           WHERE id = ? AND tenant_id = ?`
        )
        .run(
          input.name ?? existing.name,
          input.slug ?? existing.slug,
          JSON.stringify(input.channel_variants ?? existing.channel_variants),
          templateId,
          tenantId
        );
    } catch (err) {
      if (err instanceof Error && err.message.includes('UNIQUE constraint')) {
        const conflict = new Error(`Template slug "${input.slug}" already exists`);
        (conflict as Error & { code: string; statusCode: number }).code = 'STATE_CONFLICT';
        (conflict as Error & { code: string; statusCode: number }).statusCode = 409;
        throw conflict;
      }
      throw err;
    }
    return this.getTemplate(templateId)!;
  }

  public deleteTemplate(templateId: string, tenantId: string): { deleted: boolean; inUse?: boolean } {
    const existing = this.getTemplate(templateId);
    if (!existing || existing.tenant_id !== tenantId) return { deleted: false };
    const refs = (
      this.db
        .prepare('SELECT COUNT(*) as count FROM notification_jobs WHERE template_id = ?')
        .get(templateId) as { count: number }
    ).count;
    if (refs > 0) return { deleted: false, inUse: true };
    this.db.prepare('DELETE FROM notification_templates WHERE id = ? AND tenant_id = ?').run(templateId, tenantId);
    return { deleted: true };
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
    tenantId?: string;
    status?: JobStatus;
    channel?: Channel;
    limit?: number;
  }): NotificationJob[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.tenantId) {
      clauses.push('tenant_id = ?');
      params.push(filters.tenantId);
    }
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

  public listSimulatorRuns(tenantId: string, limit: number = 25): NotificationJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE tenant_id = ? AND metadata_json LIKE '%"is_simulator":true%'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(tenantId, Math.min(Math.max(limit, 1), 100)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  public insertJob(job: NotificationJob): void {
    this.db
      .prepare(
        `INSERT INTO notification_jobs (
          id, tenant_id, idempotency_key, policy_id, template_id, recurring_schedule_id,
          recipient_json, payload_json, metadata_json, status, current_step_index,
          current_retry, delivered_channel, failure_reason, last_error,
          scheduled_at, next_retry_at, ack_deadline_at, lease_owner, lease_expires_at,
          expires_at, completed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        job.last_error,
        job.scheduled_at,
        job.next_retry_at,
        job.ack_deadline_at,
        job.lease_owner,
        job.lease_expires_at,
        job.expires_at,
        job.completed_at,
        job.created_at,
        job.updated_at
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
        | 'last_error'
        | 'scheduled_at'
        | 'next_retry_at'
        | 'ack_deadline_at'
        | 'lease_owner'
        | 'lease_expires_at'
        | 'completed_at'
      >
    >
  ): void {
    const fields: string[] = ['updated_at = ?'];
    const values: Array<string | number | null> = [new Date().toISOString()];
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) {
        fields.push(`${k} = ?`);
        values.push(v as string | number | null);
      }
    }
    values.push(jobId);
    this.db.prepare(`UPDATE notification_jobs SET ${fields.join(', ')} WHERE id = ?`).run(...values);
  }

  /**
   * Atomically claims due SCHEDULED or RETRY_WAIT jobs by transitioning them to QUEUED
   * inside an IMMEDIATE SQLite transaction so concurrent pollers never double-claim.
   */
  public claimDueJobs(nowIso: string, limit: number = 25): NotificationJob[] {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const candidates = this.db
        .prepare(
          `SELECT id FROM notification_jobs
           WHERE (status = 'SCHEDULED' AND scheduled_at <= ?)
              OR (status = 'RETRY_WAIT' AND next_retry_at IS NOT NULL AND next_retry_at <= ?)
           ORDER BY COALESCE(next_retry_at, scheduled_at) ASC
           LIMIT ?`
        )
        .all(nowIso, nowIso, limit) as Array<{ id: string }>;

      if (candidates.length === 0) {
        this.db.exec('COMMIT');
        return [];
      }

      const claimed: NotificationJob[] = [];
      const updateStmt = this.db.prepare(
        `UPDATE notification_jobs
         SET status = 'QUEUED', next_retry_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('SCHEDULED', 'RETRY_WAIT')
         RETURNING *`
      );
      for (const c of candidates) {
        const row = updateStmt.get(nowIso, c.id) as Record<string, unknown> | undefined;
        if (row) claimed.push(this.mapJob(row));
      }
      this.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public findExpiredAckJobs(nowIso: string, limit: number = 25): NotificationJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE status = 'AWAITING_ACK' AND ack_deadline_at IS NOT NULL AND ack_deadline_at <= ?
         ORDER BY ack_deadline_at ASC
         LIMIT ?`
      )
      .all(nowIso, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  public findReconcilableJobs(limit: number = 10): NotificationJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE status = 'RECONCILIATION_REQUIRED'
         ORDER BY updated_at ASC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  public findRecoverableJobs(nowIso: string = new Date().toISOString()): NotificationJob[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM notification_jobs
         WHERE status IN ('QUEUED', 'RETRY_WAIT', 'AWAITING_ACK')
            OR (status = 'DISPATCHING' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
            OR (status = 'SCHEDULED' AND expires_at IS NOT NULL AND expires_at <= ?)
         ORDER BY created_at ASC`
      )
      .all(nowIso, nowIso) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapJob(r));
  }

  /**
   * Acquires an atomic processing lease for a job so two concurrent workers
   * cannot process the same job simultaneously.
   */
  public claimJobLease(
    jobId: string,
    workerId: string,
    leaseDurationMs: number = 30_000,
    nowMs: number = Date.now()
  ): boolean {
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + leaseDurationMs).toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = this.db
        .prepare(
          `UPDATE notification_jobs
           SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
           WHERE id = ?
             AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at IS NULL OR lease_expires_at <= ?)`
        )
        .run(workerId, expiresIso, nowIso, jobId, workerId, nowIso);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public releaseJobLease(jobId: string, workerId: string): void {
    this.db
      .prepare(
        `UPDATE notification_jobs
         SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND lease_owner = ?`
      )
      .run(new Date().toISOString(), jobId, workerId);
  }

  /**
   * Atomically claims and advances due recurring schedules so concurrent
   * scheduler ticks never spawn duplicate jobs for the same cron window.
   */
  public claimDueRecurringSchedules(
    nowIso: string,
    computeNextRunIso: (sched: RecurringSchedule) => string
  ): Array<{ schedule: RecurringSchedule; slotRunAt: string }> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const due = this.db
        .prepare(
          `SELECT * FROM recurring_schedules
           WHERE status = 'ACTIVE' AND next_run_at <= ?
           ORDER BY next_run_at ASC`
        )
        .all(nowIso) as Array<Record<string, unknown>>;

      const claimed: Array<{ schedule: RecurringSchedule; slotRunAt: string }> = [];
      const updateStmt = this.db.prepare(
        `UPDATE recurring_schedules
         SET next_run_at = ?
         WHERE id = ? AND status = 'ACTIVE' AND next_run_at = ?`
      );

      for (const row of due) {
        const sched = this.mapSchedule(row);
        const slotRunAt = sched.next_run_at;
        const nextIso = computeNextRunIso(sched);
        const res = updateStmt.run(nextIso, sched.id, slotRunAt);
        if (Number(res.changes) > 0) {
          claimed.push({ schedule: { ...sched, next_run_at: nextIso }, slotRunAt });
        }
      }

      this.db.exec('COMMIT');
      return claimed;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  public getLatestAwaitingAttempt(jobId: string): DeliveryAttempt | undefined {
    return this.db
      .prepare(
        `SELECT * FROM delivery_attempts
         WHERE job_id = ? AND status IN ('AWAITING_ACK', 'UNKNOWN')
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(jobId) as DeliveryAttempt | undefined;
  }

  public getProviderHealth(providerConfigId: string): ProviderHealthRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM provider_health WHERE provider_config_id = ?')
      .get(providerConfigId) as
      | {
          provider_config_id: string;
          circuit_state: CircuitState;
          simulation_mode: SimulationMode;
          consecutive_failures: number;
          outcomes_json: string;
          opened_at: string | null;
          last_success_at: string | null;
          last_error_at: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return undefined;
    return {
      provider_config_id: row.provider_config_id,
      circuit_state: row.circuit_state,
      simulation_mode: row.simulation_mode,
      consecutive_failures: row.consecutive_failures,
      outcomes: JSON.parse(row.outcomes_json) as boolean[],
      opened_at: row.opened_at,
      last_success_at: row.last_success_at,
      last_error_at: row.last_error_at,
      updated_at: row.updated_at,
    };
  }

  public upsertProviderHealth(rec: ProviderHealthRecord): void {
    this.db
      .prepare(
        `INSERT INTO provider_health (
          provider_config_id, circuit_state, simulation_mode, consecutive_failures,
          outcomes_json, opened_at, last_success_at, last_error_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider_config_id) DO UPDATE SET
          circuit_state = excluded.circuit_state,
          simulation_mode = excluded.simulation_mode,
          consecutive_failures = excluded.consecutive_failures,
          outcomes_json = excluded.outcomes_json,
          opened_at = excluded.opened_at,
          last_success_at = excluded.last_success_at,
          last_error_at = excluded.last_error_at,
          updated_at = excluded.updated_at`
      )
      .run(
        rec.provider_config_id,
        rec.circuit_state,
        rec.simulation_mode,
        rec.consecutive_failures,
        JSON.stringify(rec.outcomes),
        rec.opened_at,
        rec.last_success_at,
        rec.last_error_at,
        rec.updated_at
      );
  }

  public recordWebhookEventIfNew(input: {
    provider_name: string;
    external_event_id: string;
    provider_msg_id: string | null;
    payload_hash: string;
  }): boolean {
    const id = `whk_${crypto.randomBytes(6).toString('hex')}`;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_events (
          id, provider_name, external_event_id, provider_msg_id, payload_hash, received_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.provider_name,
        input.external_event_id,
        input.provider_msg_id,
        input.payload_hash,
        new Date().toISOString()
      );
    return Number(res.changes) > 0;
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
    tenantId?: string;
    event_type?: string;
    channel?: Channel;
    job_id?: string;
    limit?: number;
  }): DeliveryLog[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filters?.tenantId) {
      clauses.push('j.tenant_id = ?');
      params.push(filters.tenantId);
    }
    if (filters?.event_type) {
      clauses.push('l.event_type = ?');
      params.push(filters.event_type);
    }
    if (filters?.channel) {
      clauses.push('l.channel = ?');
      params.push(filters.channel);
    }
    if (filters?.job_id) {
      clauses.push('l.job_id = ?');
      params.push(filters.job_id);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 300);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT l.* FROM delivery_logs l
         JOIN notification_jobs j ON j.id = l.job_id
         ${where}
         ORDER BY l.id DESC LIMIT ?`
      )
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

  public getAnalyticsSummary(tenantId: string = DEFAULT_TENANT_ID) {
    const statusRows = this.db
      .prepare('SELECT status, COUNT(*) as count FROM notification_jobs WHERE tenant_id = ? GROUP BY status')
      .all(tenantId) as Array<{ status: JobStatus; count: number }>;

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
         WHERE tenant_id = ? AND status = 'DELIVERED' AND delivered_channel IS NOT NULL
         GROUP BY delivered_channel`
      )
      .all(tenantId) as Array<{ delivered_channel: Channel; count: number }>;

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
           WHERE tenant_id = ? AND status = 'DELIVERED' AND current_step_index > 0`
        )
        .get(tenantId) as { count: number }
    ).count;

    const deliveredCount = byStatus['DELIVERED'] ?? 0;
    const failedCount = (byStatus['FAILED'] ?? 0) + (byStatus['EXPIRED'] ?? 0);
    const terminalCount = deliveredCount + failedCount;

    const deliveryRate = terminalCount > 0 ? Number(((deliveredCount / terminalCount) * 100).toFixed(2)) : 100;
    const fallbackRecoveryRate =
      deliveredCount > 0 ? Number(((fallbackRescued / deliveredCount) * 100).toFixed(2)) : 0;

    const avgLatencyRow = this.db
      .prepare(
        `SELECT AVG(a.latency_ms) as avg_ms, COUNT(*) as total_attempts,
                SUM(CASE WHEN a.attempt_number > 1 OR a.status = 'RETRY_SCHEDULED' THEN 1 ELSE 0 END) as retry_attempts
         FROM delivery_attempts a
         JOIN notification_jobs j ON j.id = a.job_id
         WHERE j.tenant_id = ?`
      )
      .get(tenantId) as { avg_ms: number | null; total_attempts: number; retry_attempts: number | null };

    const channelAttemptRows = this.db
      .prepare(
        `SELECT a.channel,
                COUNT(*) as total,
                SUM(CASE WHEN a.status IN ('DELIVERED', 'LATE_DELIVERED') THEN 1 ELSE 0 END) as delivered,
                SUM(CASE WHEN a.status IN ('FAILED', 'TIMED_OUT') THEN 1 ELSE 0 END) as failed
         FROM delivery_attempts a
         JOIN notification_jobs j ON j.id = a.job_id
         WHERE j.tenant_id = ?
         GROUP BY a.channel`
      )
      .all(tenantId) as Array<{ channel: Channel; total: number; delivered: number; failed: number }>;

    const channelStats: Record<Channel, { total: number; delivered: number; failed: number }> = {
      whatsapp: { total: 0, delivered: 0, failed: 0 },
      sms: { total: 0, delivered: 0, failed: 0 },
      email: { total: 0, delivered: 0, failed: 0 },
    };
    for (const r of channelAttemptRows) {
      channelStats[r.channel] = { total: r.total, delivered: r.delivered, failed: r.failed };
    }

    const failureReasonRows = this.db
      .prepare(
        `SELECT a.error_code as reason, COUNT(*) as count
         FROM delivery_attempts a
         JOIN notification_jobs j ON j.id = a.job_id
         WHERE j.tenant_id = ? AND a.error_code IS NOT NULL
         GROUP BY a.error_code
         ORDER BY count DESC
         LIMIT 8`
      )
      .all(tenantId) as Array<{ reason: string; count: number }>;

    const dailyRows = this.db
      .prepare(
        `SELECT substr(created_at, 1, 10) as day,
                COUNT(*) as total,
                SUM(CASE WHEN status = 'DELIVERED' THEN 1 ELSE 0 END) as delivered,
                SUM(CASE WHEN status IN ('FAILED', 'EXPIRED') THEN 1 ELSE 0 END) as failed
         FROM notification_jobs
         WHERE tenant_id = ?
         GROUP BY day
         ORDER BY day ASC
         LIMIT 14`
      )
      .all(tenantId) as Array<{ day: string; total: number; delivered: number; failed: number }>;

    return {
      total_jobs: totalJobs,
      by_status: byStatus,
      delivered_count: deliveredCount,
      failed_count: failedCount,
      fallback_rescued_count: fallbackRescued,
      delivery_success_rate_pct: deliveryRate,
      fallback_recovery_rate_pct: fallbackRecoveryRate,
      avg_delivery_ms: avgLatencyRow.avg_ms ? Math.round(avgLatencyRow.avg_ms) : 0,
      total_attempts: avgLatencyRow.total_attempts ?? 0,
      retry_attempts: avgLatencyRow.retry_attempts ?? 0,
      delivered_by_channel: deliveredByChannel,
      channel_stats: channelStats,
      failure_reasons: failureReasonRows,
      daily_volume: dailyRows,
    };
  }

  public createTenantWithKey(input: { name: string; role?: ApiKeyRole }): {
    tenant_id: string;
    api_key: string;
    record: ApiKeyRecord;
  } {
    const tenantId = `ten_${crypto.randomBytes(6).toString('hex')}`;
    const rawKey = `pingu_${crypto.randomBytes(18).toString('hex')}`;
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO tenants (id, name, api_key_hash, webhook_url, webhook_secret, created_at)
         VALUES (?, ?, ?, NULL, ?, ?)`
      )
      .run(tenantId, input.name, hash, `whsec_${crypto.randomBytes(12).toString('hex')}`, now);

    const created = this.createApiKey({
      tenant_id: tenantId,
      name: `${input.name} Primary Key`,
      role: input.role ?? 'ADMIN',
      rawKeyOverride: rawKey,
    });

    return { tenant_id: tenantId, api_key: created.api_key, record: created.record };
  }

  public updateTenantWebhook(tenantId: string, webhookUrl: string | null): void {
    this.db.prepare('UPDATE tenants SET webhook_url = ? WHERE id = ?').run(webhookUrl, tenantId);
  }

  public verifyApiKey(rawKey: string): { tenantId: string; apiKeyId: string; role: ApiKeyRole } | null {
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const row = this.db
      .prepare(
        `SELECT id, tenant_id, role, is_active, expires_at
         FROM api_keys
         WHERE key_hash = ?`
      )
      .get(hash) as
      | {
          id: string;
          tenant_id: string;
          role: ApiKeyRole;
          is_active: number;
          expires_at: string | null;
        }
      | undefined;

    if (!row || !row.is_active) return null;
    if (
      row.id === 'key_default_dev' &&
      process.env['NODE_ENV'] === 'production' &&
      process.env['PINGU_ALLOW_DEV_KEY'] !== 'true'
    ) {
      return null;
    }
    if (row.expires_at && Date.now() >= new Date(row.expires_at).getTime()) {
      return null;
    }

    this.db
      .prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), row.id);

    return { tenantId: row.tenant_id, apiKeyId: row.id, role: row.role };
  }

  public listApiKeys(tenantId: string): ApiKeyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, tenant_id, name, key_prefix, role, is_active, last_used_at, expires_at, created_at, revoked_at
         FROM api_keys
         WHERE tenant_id = ?
         ORDER BY created_at DESC`
      )
      .all(tenantId) as Array<{
      id: string;
      tenant_id: string;
      name: string;
      key_prefix: string;
      role: ApiKeyRole;
      is_active: number;
      last_used_at: string | null;
      expires_at: string | null;
      created_at: string;
      revoked_at: string | null;
    }>;
    return rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) }));
  }

  public createApiKey(input: {
    tenant_id: string;
    name: string;
    role: ApiKeyRole;
    expires_at?: string | null;
    rawKeyOverride?: string;
  }): { api_key: string; record: ApiKeyRecord } {
    const id = `key_${crypto.randomBytes(6).toString('hex')}`;
    const rawKey = input.rawKeyOverride ?? `pingu_${crypto.randomBytes(18).toString('hex')}`;
    const prefix = rawKey.slice(0, 10);
    const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO api_keys (id, tenant_id, name, key_prefix, key_hash, role, is_active, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(id, input.tenant_id, input.name, prefix, hash, input.role, input.expires_at ?? null, now);

    const record = this.listApiKeys(input.tenant_id).find((k) => k.id === id)!;
    return { api_key: rawKey, record };
  }

  public revokeApiKey(tenantId: string, keyId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE api_keys
         SET is_active = 0, revoked_at = ?
         WHERE id = ? AND tenant_id = ? AND is_active = 1`
      )
      .run(new Date().toISOString(), keyId, tenantId);
    return Number(res.changes) > 0;
  }

  public rotateApiKey(
    tenantId: string,
    keyId: string
  ): { api_key: string; record: ApiKeyRecord } | null {
    const existing = this.listApiKeys(tenantId).find((k) => k.id === keyId);
    if (!existing) return null;
    this.revokeApiKey(tenantId, keyId);
    return this.createApiKey({
      tenant_id: tenantId,
      name: existing.name,
      role: existing.role,
      expires_at: existing.expires_at,
    });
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
      last_error: (r['last_error'] as string | null) ?? null,
      scheduled_at: r['scheduled_at'] as string,
      next_retry_at: (r['next_retry_at'] as string | null) ?? null,
      ack_deadline_at: (r['ack_deadline_at'] as string | null) ?? null,
      lease_owner: (r['lease_owner'] as string | null) ?? null,
      lease_expires_at: (r['lease_expires_at'] as string | null) ?? null,
      expires_at: (r['expires_at'] as string | null) ?? null,
      completed_at: (r['completed_at'] as string | null) ?? null,
      created_at: r['created_at'] as string,
      updated_at: (r['updated_at'] as string) || (r['created_at'] as string),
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
