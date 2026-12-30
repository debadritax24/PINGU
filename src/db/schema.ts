import type { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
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

  applyAdditiveMigrations(db);
}

export function applyAdditiveMigrations(db: DatabaseSync): void {
  const applied = new Set(
    (
      db.prepare('SELECT version FROM schema_migrations').all() as Array<{
        version: number;
      }>
    ).map((r) => r.version)
  );

  if (!applied.has(1)) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(notification_jobs)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    db.exec('BEGIN');
    try {
      if (!cols.has('next_retry_at')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN next_retry_at TEXT;');
      }
      if (!cols.has('ack_deadline_at')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN ack_deadline_at TEXT;');
      }
      if (!cols.has('last_error')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN last_error TEXT;');
      }
      if (!cols.has('updated_at')) {
        db.exec("ALTER TABLE notification_jobs ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';");
        db.exec("UPDATE notification_jobs SET updated_at = created_at WHERE updated_at = '';");
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_retry ON notification_jobs(status, next_retry_at);');
      db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_ack ON notification_jobs(status, ack_deadline_at);');
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        1,
        'durable_deadlines_and_provider_health',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(2)) {
    db.exec('BEGIN');
    try {
      db.exec(`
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
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        2,
        'api_keys_and_rbac',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(3)) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(notification_jobs)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    db.exec('BEGIN');
    try {
      if (!cols.has('lease_owner')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN lease_owner TEXT;');
      }
      if (!cols.has('lease_expires_at')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN lease_expires_at TEXT;');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_lease ON notification_jobs(status, lease_expires_at);');
      db.exec(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_attempts_unique_step
         ON delivery_attempts(job_id, step_order, attempt_number);`
      );
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        3,
        'persistent_leases_and_attempt_dedupe',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(4)) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(provider_configs)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    db.exec('BEGIN');
    try {
      if (!cols.has('credentials_enc')) {
        db.exec('ALTER TABLE provider_configs ADD COLUMN credentials_enc TEXT;');
      }
      if (!cols.has('credentials_updated_at')) {
        db.exec('ALTER TABLE provider_configs ADD COLUMN credentials_updated_at TEXT;');
      }
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        4,
        'encrypted_provider_credentials',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(5)) {
    db.exec('BEGIN');
    try {
      const legacyTenants = db
        .prepare(
          "SELECT id FROM tenants WHERE webhook_secret IS NULL OR webhook_secret = '' OR webhook_secret = 'pingu_whsec_demo'"
        )
        .all() as Array<{ id: string }>;
      const updateSecret = db.prepare('UPDATE tenants SET webhook_secret = ? WHERE id = ?');
      for (const t of legacyTenants) {
        updateSecret.run(`whsec_${crypto.randomBytes(16).toString('hex')}`, t.id);
      }
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        5,
        'rotate_demo_webhook_secret',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(6)) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(notification_jobs)').all() as Array<{ name: string }>).map(
        (c) => c.name
      )
    );
    db.exec('BEGIN');
    try {
      if (!cols.has('is_simulator')) {
        db.exec('ALTER TABLE notification_jobs ADD COLUMN is_simulator INTEGER NOT NULL DEFAULT 0;');
        db.exec(
          `UPDATE notification_jobs SET is_simulator = 1 WHERE metadata_json LIKE '%"is_simulator":true%';`
        );
      }
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_jobs_tenant_created ON notification_jobs(tenant_id, created_at DESC);'
      );
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_jobs_simulator ON notification_jobs(tenant_id, is_simulator, created_at DESC);'
      );
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        6,
        'analytics_indexes_and_simulator_flag',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  if (!applied.has(7)) {
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS outbound_webhook_deliveries (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
          event_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          target_url TEXT NOT NULL,
          status TEXT NOT NULL,
          http_status INTEGER,
          attempt_count INTEGER NOT NULL DEFAULT 1,
          error_message TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_outbound_deliveries_tenant
          ON outbound_webhook_deliveries(tenant_id, created_at DESC);
      `);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        7,
        'outbound_webhook_deliveries',
        new Date().toISOString()
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
