import crypto from 'node:crypto';
import { CHANNEL_ADAPTERS, extractProviderMessageId } from '../adapters/channelAdapters.ts';
import { validateOutboundWebhookUrl } from '../security/ssrf.ts';
import { resolveInboundProvider } from '../security/webhookAuth.ts';
import type { PinguDatabase } from '../db/database.ts';
import { DEFAULT_TENANT_ID } from '../db/database.ts';
import {
  ConflictError,
  NoEligibleChannelError,
  NotFoundError,
  ValidationError,
} from '../shared/errors.ts';
import type {
  Channel,
  DeliveryAttempt,
  FailureClass,
  NotificationJob,
  NotificationPayload,
  RecipientInfo,
} from '../shared/types.ts';
import type { ProviderCircuitBreaker } from './circuitBreaker.ts';
import { computeNextQuietHoursEnd, computeNextRunAfter, getLocalHour } from './cron.ts';

export interface OrchestratorOptions {
  pollIntervalMs?: number;
  /** Multiplier for retry/ack seconds (1000 in prod, smaller e.g. 20 in fast tests). */
  timeScaleMs?: number;
  /** Optional hook invoked when PINGU emits an outbound webhook event. */
  onOutboundEvent?: (event: OutboundWebhookEvent) => void | Promise<void>;
  /** Optional custom fetch implementation for outbound webhooks. */
  outboundFetch?: typeof globalThis.fetch;
  /** Timeout in ms for outbound webhook HTTP requests (default 5000). */
  outboundWebhookTimeoutMs?: number;
}

export interface OutboundWebhookEvent {
  event_id: string;
  event_type:
    | 'notification.delivered'
    | 'notification.fallback_triggered'
    | 'notification.failed'
    | 'notification.expired';
  timestamp: string;
  data: Record<string, unknown>;
}

export interface ScheduleNotificationInput {
  tenant_id?: string;
  idempotency_key?: string | null;
  policy_id: string;
  template_id?: string | null;
  recurring_schedule_id?: string | null;
  scheduled_at?: string | null;
  expires_at?: string | null;
  recipient: RecipientInfo;
  variables?: Record<string, string>;
  message_override?: NotificationPayload['message_override'];
  metadata?: Record<string, unknown>;
}

export class NotificationOrchestrator {
  private readonly db: PinguDatabase;
  private readonly breaker: ProviderCircuitBreaker;
  private readonly pollIntervalMs: number;
  private readonly timeScaleMs: number;
  private readonly onOutboundEvent?: (event: OutboundWebhookEvent) => void | Promise<void>;
  private readonly outboundFetch: typeof globalThis.fetch;
  private readonly outboundWebhookTimeoutMs: number;

  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly activeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly jobLocks = new Map<string, Promise<void>>();
  private readonly pendingWebhooks = new Set<Promise<void>>();
  private readonly outboundAbortControllers = new Set<AbortController>();
  private readonly lastReconcileAttemptMs = new Map<string, number>();
  private readonly workerId = `wrk_${crypto.randomBytes(4).toString('hex')}`;
  private stopped = false;
  private isTicking = false;

  constructor(
    db: PinguDatabase,
    breaker: ProviderCircuitBreaker,
    options: OrchestratorOptions = {}
  ) {
    this.db = db;
    this.breaker = breaker;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.timeScaleMs = options.timeScaleMs ?? 1000;
    this.onOutboundEvent = options.onOutboundEvent;
    this.outboundFetch = options.outboundFetch ?? globalThis.fetch;
    this.outboundWebhookTimeoutMs = options.outboundWebhookTimeoutMs ?? 5000;
  }

  public start(): void {
    this.stopped = false;
    void this.recoverPendingJobs();
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.tickScheduler();
    }, this.pollIntervalMs);
  }

  public async recoverPendingJobs(): Promise<number> {
    if (this.stopped) return 0;
    const nowIso = new Date().toISOString();
    const jobs = this.db.findRecoverableJobs(nowIso);
    const nowMs = Date.now();

    for (const job of jobs) {
      if (this.stopped) break;

      if (job.status === 'SCHEDULED' && job.expires_at && nowMs >= new Date(job.expires_at).getTime()) {
        this.db.appendLog({
          job_id: job.id,
          event_type: 'RECOVERY_EXPIRED',
          details: { expires_at: job.expires_at },
        });
        this.scheduleTimer(`dispatch:${job.id}`, 5, () => this.processJobStep(job.id));
        continue;
      }

      if (job.status === 'QUEUED' || job.status === 'DISPATCHING') {
        this.db.appendLog({
          job_id: job.id,
          event_type: 'RECOVERY_REQUEUED',
          details: { previous_status: job.status },
        });
        this.scheduleTimer(`dispatch:${job.id}`, 5, () => this.processJobStep(job.id));
        continue;
      }

      if (job.status === 'RETRY_WAIT') {
        const dueMs = job.next_retry_at ? new Date(job.next_retry_at).getTime() : nowMs;
        const delayMs = Math.max(1, dueMs - nowMs);
        this.db.appendLog({
          job_id: job.id,
          event_type: 'RECOVERY_RETRY_ARMED',
          details: { next_retry_at: job.next_retry_at, delay_ms: delayMs },
        });
        this.scheduleTimer(`retry:${job.id}`, delayMs, () => this.processJobStep(job.id));
        continue;
      }

      if (job.status === 'AWAITING_ACK') {
        const attempt = this.db.getLatestAwaitingAttempt(job.id);
        if (!attempt) continue;
        const dueMs = job.ack_deadline_at ? new Date(job.ack_deadline_at).getTime() : nowMs;
        const delayMs = Math.max(1, dueMs - nowMs);
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attempt.id,
          event_type: 'RECOVERY_ACK_ARMED',
          details: { ack_deadline_at: job.ack_deadline_at, delay_ms: delayMs },
        });
        this.scheduleTimer(`ack:${attempt.id}`, delayMs, () =>
          this.handleAckTimeout(job.id, attempt.id)
        );
      }
    }

    return jobs.length;
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.activeTimers.values()) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
    for (const controller of this.outboundAbortControllers) {
      controller.abort(new Error('Orchestrator stopping'));
    }
    this.outboundAbortControllers.clear();
    await Promise.allSettled([
      ...Array.from(this.jobLocks.values()),
      ...Array.from(this.pendingWebhooks),
    ]);
  }

  private async withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.jobLocks.get(jobId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.jobLocks.set(jobId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.jobLocks.get(jobId) === chained) {
        this.jobLocks.delete(jobId);
      }
    }
  }

  private async withJobLease<T>(
    jobId: string,
    fn: () => Promise<T>
  ): Promise<{ acquired: true; result: T } | { acquired: false }> {
    return this.withJobLock(jobId, async () => {
      if (!this.db.claimJobLease(jobId, this.workerId)) {
        return { acquired: false };
      }
      try {
        const result = await fn();
        return { acquired: true, result };
      } finally {
        this.db.releaseJobLease(jobId, this.workerId);
      }
    });
  }

  private clearAllJobTimers(jobId: string): void {
    this.clearTimer(`dispatch:${jobId}`);
    this.clearTimer(`retry:${jobId}`);
    for (const att of this.db.listAttemptsForJob(jobId)) {
      this.clearTimer(`ack:${att.id}`);
    }
  }

  private scheduleTimer(key: string, delayMs: number, fn: () => Promise<void>): void {
    const existing = this.activeTimers.get(key);
    if (existing) clearTimeout(existing);
    if (this.stopped) return;

    const timer = setTimeout(() => {
      this.activeTimers.delete(key);
      if (!this.stopped) {
        void fn();
      }
    }, Math.max(1, delayMs));

    this.activeTimers.set(key, timer);
  }

  private clearTimer(key: string): void {
    const existing = this.activeTimers.get(key);
    if (existing) {
      clearTimeout(existing);
      this.activeTimers.delete(key);
    }
  }

  public async scheduleNotification(
    input: ScheduleNotificationInput,
    options: { awaitImmediateDispatch?: boolean } = {}
  ): Promise<{ job: NotificationJob; deduplicated: boolean }> {
    const tenantId = input.tenant_id ?? DEFAULT_TENANT_ID;

    if (input.idempotency_key) {
      const existing = this.db.getJobByIdempotency(tenantId, input.idempotency_key);
      if (existing) {
        return { job: existing, deduplicated: true };
      }
    }

    const policy = this.db.getPolicy(input.policy_id);
    if (!policy || policy.tenant_id !== tenantId) {
      throw new NotFoundError(`Fallback policy "${input.policy_id}" not found`);
    }

    if (input.template_id) {
      const tpl = this.db.getTemplate(input.template_id);
      if (!tpl || tpl.tenant_id !== tenantId) {
        throw new NotFoundError(`Template "${input.template_id}" not found`);
      }
    }

    // Ensure at least one step in policy has a usable, non-opted-out contact
    const optOuts = new Set(input.recipient.opt_outs ?? []);
    const hasEligibleChannel = policy.steps.some((step) => {
      if (optOuts.has(step.channel)) return false;
      const adapter = CHANNEL_ADAPTERS[step.channel];
      const contact = adapter.getContact(input.recipient);
      return Boolean(contact && adapter.validateContact(contact).valid);
    });

    if (!hasEligibleChannel) {
      throw new NoEligibleChannelError(
        'Recipient has no valid, non-opted-out contact details matching any channel in the policy'
      );
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const targetDate = input.scheduled_at ? new Date(input.scheduled_at) : now;
    if (Number.isNaN(targetDate.getTime())) {
      throw new ValidationError('Invalid scheduled_at timestamp');
    }

    let expiresIso: string | null = null;
    if (input.expires_at) {
      const parsedExp = new Date(input.expires_at);
      if (Number.isNaN(parsedExp.getTime())) {
        throw new ValidationError('Invalid expires_at timestamp');
      }
      expiresIso = parsedExp.toISOString();
    }

    const isFuture = targetDate.getTime() - now.getTime() > 1000;
    const job: NotificationJob = {
      id: `ntf_${crypto.randomBytes(6).toString('hex')}`,
      tenant_id: tenantId,
      idempotency_key: input.idempotency_key ?? null,
      policy_id: policy.id,
      template_id: input.template_id ?? null,
      recurring_schedule_id: input.recurring_schedule_id ?? null,
      recipient: input.recipient,
      payload: {
        variables: input.variables ?? {},
        message_override: input.message_override,
      },
      metadata: input.metadata ?? {},
      status: isFuture ? 'SCHEDULED' : 'QUEUED',
      current_step_index: 0,
      current_retry: 0,
      delivered_channel: null,
      failure_reason: null,
      last_error: null,
      scheduled_at: targetDate.toISOString(),
      next_retry_at: null,
      ack_deadline_at: null,
      lease_owner: null,
      lease_expires_at: null,
      expires_at: expiresIso,
      completed_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };

    try {
      this.db.insertJob(job);
    } catch (err) {
      if (
        input.idempotency_key &&
        err instanceof Error &&
        err.message.includes('UNIQUE constraint')
      ) {
        const existing = this.db.getJobByIdempotency(tenantId, input.idempotency_key);
        if (existing) {
          return { job: existing, deduplicated: true };
        }
      }
      throw err;
    }
    this.db.appendLog({
      job_id: job.id,
      event_type: isFuture ? 'SCHEDULED' : 'CREATED',
      details: {
        policy_id: policy.id,
        scheduled_at: job.scheduled_at,
        channels: policy.steps.map((s) => s.channel),
      },
      occurred_at: nowIso,
    });

    if (!isFuture) {
      if (options.awaitImmediateDispatch) {
        await this.processJobStep(job.id);
      } else {
        this.scheduleTimer(`dispatch:${job.id}`, 10, () => this.processJobStep(job.id));
      }
    }

    return { job: this.db.getJob(job.id)!, deduplicated: false };
  }

  public async cancelNotification(jobId: string): Promise<NotificationJob> {
    const lease = await this.withJobLease(jobId, async () => {
      const job = this.db.getJob(jobId);
      if (!job) {
        throw new NotFoundError(`Notification "${jobId}" not found`);
      }

      if (job.status !== 'SCHEDULED' && job.status !== 'QUEUED' && job.status !== 'RETRY_WAIT') {
        throw new ConflictError(`Cannot cancel notification in status "${job.status}"`);
      }

      this.clearAllJobTimers(job.id);
      const nowIso = new Date().toISOString();
      this.db.updateJobState(job.id, {
        status: 'CANCELED',
        next_retry_at: null,
        ack_deadline_at: null,
        completed_at: nowIso,
      });
      this.db.appendLog({
        job_id: job.id,
        event_type: 'CANCELED',
        occurred_at: nowIso,
      });

      return this.db.getJob(job.id)!;
    });
    if (!lease.acquired) {
      throw new ConflictError(`Notification "${jobId}" is currently locked by another worker`);
    }
    return lease.result;
  }

  public async rescheduleNotification(jobId: string, scheduledAt: string): Promise<NotificationJob> {
    const lease = await this.withJobLease(jobId, async () => {
      const job = this.db.getJob(jobId);
      if (!job) {
        throw new NotFoundError(`Notification "${jobId}" not found`);
      }

      if (job.status !== 'SCHEDULED') {
        throw new ConflictError(
          `Only SCHEDULED notifications can be rescheduled (current: ${job.status})`
        );
      }

      const parsed = new Date(scheduledAt);
      if (Number.isNaN(parsed.getTime())) {
        throw new ValidationError('Invalid scheduled_at timestamp');
      }

      const iso = parsed.toISOString();
      this.db.updateJobState(job.id, { scheduled_at: iso });
      this.db.appendLog({
        job_id: job.id,
        event_type: 'RESCHEDULED',
        details: { scheduled_at: iso },
      });

      return this.db.getJob(job.id)!;
    });
    if (!lease.acquired) {
      throw new ConflictError(`Notification "${jobId}" is currently locked by another worker`);
    }
    return lease.result;
  }

  public async tickScheduler(): Promise<void> {
    if (this.stopped || this.isTicking) return;
    this.isTicking = true;
    try {
      const now = new Date();
      const nowIso = now.toISOString();

      // 1. Atomically claim and advance due recurring schedules
      const claimedSchedules = this.db.claimDueRecurringSchedules(nowIso, (sched) =>
        computeNextRunAfter(sched.cron_expression, now, sched.timezone).toISOString()
      );
      for (const { schedule: sched, slotRunAt } of claimedSchedules) {
        try {
          await this.scheduleNotification({
            tenant_id: sched.tenant_id,
            idempotency_key: `cron:${sched.id}:${slotRunAt}`,
            policy_id: sched.policy_id,
            template_id: sched.template_id,
            recurring_schedule_id: sched.id,
            recipient: sched.recipient,
            variables: sched.payload.variables,
            message_override: sched.payload.message_override,
            metadata: { recurring_schedule_id: sched.id, slot_run_at: slotRunAt },
          });
        } catch {
          // Keep scheduler loop resilient
        }
      }

      // 2. Atomically claim due one-off scheduled and retry jobs and dispatch concurrently
      const claimedJobs = this.db.claimDueJobs(nowIso);
      for (const job of claimedJobs) {
        this.db.appendLog({
          job_id: job.id,
          event_type: 'SCHEDULE_TRIGGERED',
          details: { scheduled_at: job.scheduled_at },
        });
      }
      if (claimedJobs.length > 0) {
        await Promise.allSettled(claimedJobs.map((job) => this.processJobStep(job.id)));
      }

      // 3. Process any durable ACK deadlines that expired while timers weren't active
      const expiredAckJobs = this.db.findExpiredAckJobs(nowIso);
      if (expiredAckJobs.length > 0) {
        await Promise.allSettled(
          expiredAckJobs.map(async (job) => {
            const attempt = this.db.getLatestAwaitingAttempt(job.id);
            if (attempt) {
              await this.handleAckTimeout(job.id, attempt.id);
            }
          })
        );
      }

      // 4. Auto-reconcile RECONCILIATION_REQUIRED jobs via provider status lookup (getStatus)
      await this.reconcilePendingJobs();
    } finally {
      this.isTicking = false;
    }
  }

  public async reconcilePendingJobs(options: { force?: boolean; cooldownMs?: number } = {}): Promise<void> {
    if (this.stopped) return;
    const cooldownMs = options.cooldownMs ?? 30_000;
    const nowMs = Date.now();
    const jobs = this.db.findReconcilableJobs(10);
    for (const job of jobs) {
      if (!options.force) {
        const lastMs = this.lastReconcileAttemptMs.get(job.id) ?? 0;
        if (nowMs - lastMs < cooldownMs) continue;
      }
      const attempt = this.db.getLatestAwaitingAttempt(job.id);
      if (!attempt?.provider_msg_id) continue;
      const adapter = CHANNEL_ADAPTERS[attempt.channel];
      if (!adapter.getStatus) continue;
      this.lastReconcileAttemptMs.set(job.id, nowMs);
      try {
        const credOverrides = this.db.getDecryptedProviderCredentials(
          job.tenant_id,
          attempt.channel,
          attempt.provider_config_id ?? undefined
        );
        const status = await adapter.getStatus(attempt.provider_msg_id, credOverrides);
        if (status === 'delivered' || status === 'failed') {
          this.lastReconcileAttemptMs.delete(job.id);
          await this.reconcileJob(job.id, status, 'auto_reconciled_via_provider_lookup');
        }
      } catch {
        // Keep RECONCILIATION_REQUIRED until next eligible backoff window or operator reconciliation
      }
    }
    if (this.lastReconcileAttemptMs.size > 500) {
      for (const [id, ts] of this.lastReconcileAttemptMs.entries()) {
        if (nowMs - ts > Math.max(cooldownMs * 4, 120_000)) {
          this.lastReconcileAttemptMs.delete(id);
        }
      }
    }
  }

  public async processJobStep(jobId: string): Promise<void> {
    await this.withJobLease(jobId, async () => {
      const job = this.db.getJob(jobId);
      if (!job) return;

      // Terminal & non-dispatchable state guards
      if (
        job.status === 'DELIVERED' ||
        job.status === 'FAILED' ||
        job.status === 'CANCELED' ||
        job.status === 'EXPIRED' ||
        job.status === 'RECONCILIATION_REQUIRED' ||
        job.status === 'AWAITING_ACK'
      ) {
        return;
      }

      const isExpired = Boolean(job.expires_at && Date.now() >= new Date(job.expires_at).getTime());

      if (job.status === 'SCHEDULED' && !isExpired) {
        if (Date.now() + 500 < new Date(job.scheduled_at).getTime()) {
          return;
        }
      }

      if (job.status === 'RETRY_WAIT' && !isExpired && job.next_retry_at) {
        if (Date.now() + 50 < new Date(job.next_retry_at).getTime()) {
          return;
        }
      }

      // Expiration guard
      if (isExpired) {
        const nowIso = new Date().toISOString();
        this.db.updateJobState(job.id, {
          status: 'EXPIRED',
          failure_reason: 'JOB_EXPIRED',
          completed_at: nowIso,
        });
        this.db.appendLog({
          job_id: job.id,
          event_type: 'EXPIRED',
          details: { expires_at: job.expires_at },
          occurred_at: nowIso,
        });
        this.enqueueOutboundWebhook(job.tenant_id, 'notification.expired', {
          notification_id: job.id,
          expires_at: job.expires_at,
        });
        return;
      }

      const policy = this.db.getPolicy(job.policy_id);
      if (!policy) {
        this.db.updateJobState(job.id, {
          status: 'FAILED',
          failure_reason: 'POLICY_NOT_FOUND',
          completed_at: new Date().toISOString(),
        });
        return;
      }

      // Quiet hours guard (08:00 - 21:00 recipient local time) for non-CRITICAL policies
      if (policy.respect_quiet_hours && policy.priority !== 'CRITICAL') {
        const tz = job.recipient.timezone ?? 'UTC';
        const nowDate = new Date();
        const localHour = getLocalHour(nowDate, tz);
        if (localHour < 8 || localHour >= 21) {
          const deferDate = computeNextQuietHoursEnd(nowDate, tz);
          this.db.updateJobState(job.id, {
            status: 'SCHEDULED',
            scheduled_at: deferDate.toISOString(),
          });
          this.db.appendLog({
            job_id: job.id,
            event_type: 'QUIET_HOURS_DEFERRED',
            details: { timezone: tz, local_hour: localHour, deferred_until: deferDate.toISOString() },
          });
          return;
        }
      }

      const template = job.template_id ? this.db.getTemplate(job.template_id) : undefined;
      let stepIndex = job.current_step_index;
      let retryCount = job.current_retry;

      this.db.updateJobState(job.id, { status: 'DISPATCHING' });

      while (stepIndex < policy.steps.length) {
        const step = policy.steps[stepIndex];
        if (!step) break;
        const channel = step.channel;
        const adapter = CHANNEL_ADAPTERS[channel];
        const nowIso = new Date().toISOString();

        // 1. Pre-flight contact & opt-out checks
        const optOuts = new Set(job.recipient.opt_outs ?? []);
        const contact = adapter.getContact(job.recipient);
        const validation = contact ? adapter.validateContact(contact) : { valid: false, reason: 'MISSING_CONTACT' };

        if (optOuts.has(channel) || !contact || !validation.valid) {
          const reason = optOuts.has(channel) ? 'RECIPIENT_OPTED_OUT' : (validation.reason ?? 'MISSING_CONTACT');
          this.recordSkippedAttempt(job.id, step.step_order, channel, step.provider_config_id, step.provider_name, reason);
          stepIndex += 1;
          retryCount = 0;
          this.logFallbackIfNext(job.tenant_id, job.id, policy.steps, stepIndex - 1, reason, reason);
          continue;
        }

        // 2. Circuit breaker check (single probe when HALF_OPEN)
        if (!this.breaker.tryAcquireDispatch(step.provider_config_id)) {
          this.recordSkippedAttempt(
            job.id,
            step.step_order,
            channel,
            step.provider_config_id,
            step.provider_name,
            'CIRCUIT_OPEN'
          );
          stepIndex += 1;
          retryCount = 0;
          this.logFallbackIfNext(job.tenant_id, job.id, policy.steps, stepIndex - 1, 'PROVIDER_OUTAGE', 'CIRCUIT_OPEN');
          continue;
        }

        // 3. Render payload & dispatch
        const attemptNumber = retryCount + 1;
        const attemptId = `att_${crypto.randomBytes(6).toString('hex')}`;
        const message = adapter.renderPayload(job.recipient, job.payload, template);
        const simMode = this.breaker.getSimulationMode(step.provider_config_id);
        const adapterMode = adapter.getMode();
        const credOverrides = this.db.getDecryptedProviderCredentials(
          job.tenant_id,
          channel,
          step.provider_config_id
        );
        let result;
        try {
          result = await adapter.send(message, simMode, attemptNumber, attemptId, credOverrides);
        } catch (err) {
          this.breaker.releaseProbe(step.provider_config_id);
          throw err;
        }

        if (result.outcome === 'DELIVERED_SYNC') {
          this.breaker.recordSuccess(step.provider_config_id);
          const attempt: DeliveryAttempt = {
            id: attemptId,
            job_id: job.id,
            step_order: step.step_order,
            attempt_number: attemptNumber,
            channel,
            provider_config_id: step.provider_config_id,
            provider_name: step.provider_name,
            provider_msg_id: result.providerMsgId,
            status: 'DELIVERED',
            error_class: null,
            error_code: null,
            error_message: null,
            latency_ms: result.latencyMs,
            created_at: nowIso,
            updated_at: nowIso,
          };
          this.db.insertAttempt(attempt);
          this.db.updateJobState(job.id, {
            status: 'DELIVERED',
            current_step_index: stepIndex,
            current_retry: retryCount,
            delivered_channel: channel,
            next_retry_at: null,
            ack_deadline_at: null,
            last_error: null,
            completed_at: nowIso,
          });
          this.db.appendLog({
            job_id: job.id,
            attempt_id: attemptId,
            event_type: 'DELIVERED',
            channel,
            details: {
              provider: step.provider_name,
              provider_mode: adapterMode,
              provider_msg_id: result.providerMsgId,
              attempt_number: attemptNumber,
              latency_ms: result.latencyMs,
              fallback_step: stepIndex,
            },
            occurred_at: nowIso,
          });
          this.enqueueOutboundWebhook(job.tenant_id, 'notification.delivered', {
            notification_id: job.id,
            channel,
            provider_msg_id: result.providerMsgId,
            fallback_used: stepIndex > 0,
          });
          return;
        }

        if (result.outcome === 'ACCEPTED_ASYNC') {
          const attempt: DeliveryAttempt = {
            id: attemptId,
            job_id: job.id,
            step_order: step.step_order,
            attempt_number: attemptNumber,
            channel,
            provider_config_id: step.provider_config_id,
            provider_name: step.provider_name,
            provider_msg_id: result.providerMsgId,
            status: 'AWAITING_ACK',
            error_class: null,
            error_code: null,
            error_message: null,
            latency_ms: result.latencyMs,
            created_at: nowIso,
            updated_at: nowIso,
          };
          const ackDelayMs = step.ack_timeout_sec * this.timeScaleMs;
          const ackDeadlineIso = new Date(Date.now() + ackDelayMs).toISOString();
          this.db.insertAttempt(attempt);
          this.db.updateJobState(job.id, {
            status: 'AWAITING_ACK',
            current_step_index: stepIndex,
            current_retry: retryCount,
            next_retry_at: null,
            ack_deadline_at: ackDeadlineIso,
          });
          this.db.appendLog({
            job_id: job.id,
            attempt_id: attemptId,
            event_type: 'DISPATCHED_AWAITING_ACK',
            channel,
            details: {
              provider: step.provider_name,
              provider_mode: adapterMode,
              provider_msg_id: result.providerMsgId,
              ack_timeout_sec: step.ack_timeout_sec,
              ack_deadline_at: ackDeadlineIso,
            },
            occurred_at: nowIso,
          });

          this.scheduleTimer(
            `ack:${attemptId}`,
            ackDelayMs,
            () => this.handleAckTimeout(job.id, attemptId)
          );
          return;
        }

        // 4. Uncertain outcome -> pause for reconciliation instead of risking duplicate delivery
        if (result.errorClass === 'UNKNOWN') {
          this.breaker.releaseProbe(step.provider_config_id);
          const attempt: DeliveryAttempt = {
            id: attemptId,
            job_id: job.id,
            step_order: step.step_order,
            attempt_number: attemptNumber,
            channel,
            provider_config_id: step.provider_config_id,
            provider_name: step.provider_name,
            provider_msg_id: null,
            status: 'UNKNOWN',
            error_class: result.errorClass,
            error_code: result.errorCode,
            error_message: result.errorMessage,
            latency_ms: result.latencyMs,
            created_at: nowIso,
            updated_at: nowIso,
          };
          this.db.insertAttempt(attempt);
          this.db.updateJobState(job.id, {
            status: 'RECONCILIATION_REQUIRED',
            current_step_index: stepIndex,
            current_retry: retryCount,
            last_error: `${result.errorCode}: ${result.errorMessage}`,
          });
          this.db.appendLog({
            job_id: job.id,
            attempt_id: attemptId,
            event_type: 'RECONCILIATION_REQUIRED',
            channel,
            details: {
              error_code: result.errorCode,
              error_message: result.errorMessage,
            },
            occurred_at: nowIso,
          });
          return;
        }

        // 5. Error handling: classify & decide retry vs immediate fallback
        const isInfraFailure =
          result.errorClass === 'TRANSIENT' ||
          result.errorClass === 'PROVIDER_OUTAGE' ||
          result.errorClass === 'RATE_LIMITED';
        this.breaker.recordFailure(step.provider_config_id, isInfraFailure);

        if (
          (result.errorClass === 'TRANSIENT' || result.errorClass === 'RATE_LIMITED') &&
          retryCount < step.max_retries
        ) {
          const nextRetry = retryCount + 1;
          const capSec = Math.min(step.max_backoff_sec, step.base_delay_sec * Math.pow(2, nextRetry - 1));
          // Full jitter in [0.25*cap, cap] so retries are non-zero and spread out
          const jitteredSec = Math.max(1, Math.round(capSec * (0.25 + 0.75 * Math.random())));
          const retryDelayMs = jitteredSec * this.timeScaleMs;
          const nextRetryIso = new Date(Date.now() + retryDelayMs).toISOString();

          const attempt: DeliveryAttempt = {
            id: attemptId,
            job_id: job.id,
            step_order: step.step_order,
            attempt_number: attemptNumber,
            channel,
            provider_config_id: step.provider_config_id,
            provider_name: step.provider_name,
            provider_msg_id: null,
            status: 'RETRY_SCHEDULED',
            error_class: result.errorClass,
            error_code: result.errorCode,
            error_message: result.errorMessage,
            latency_ms: result.latencyMs,
            created_at: nowIso,
            updated_at: nowIso,
          };
          this.db.insertAttempt(attempt);
          this.db.updateJobState(job.id, {
            status: 'RETRY_WAIT',
            current_step_index: stepIndex,
            current_retry: nextRetry,
            next_retry_at: nextRetryIso,
            last_error: `${result.errorCode}: ${result.errorMessage}`,
          });
          this.db.appendLog({
            job_id: job.id,
            attempt_id: attemptId,
            event_type: 'RETRY_SCHEDULED',
            channel,
            details: {
              attempt_number: attemptNumber,
              next_retry: nextRetry,
              max_retries: step.max_retries,
              delay_sec: jitteredSec,
              next_retry_at: nextRetryIso,
              error_code: result.errorCode,
              error_message: result.errorMessage,
            },
            occurred_at: nowIso,
          });

          this.scheduleTimer(
            `retry:${job.id}`,
            retryDelayMs,
            () => this.processJobStep(job.id)
          );
          return;
        }

        // Permanent failure or retries exhausted -> log attempt failure and advance fallback
        const failedAttempt: DeliveryAttempt = {
          id: attemptId,
          job_id: job.id,
          step_order: step.step_order,
          attempt_number: attemptNumber,
          channel,
          provider_config_id: step.provider_config_id,
          provider_name: step.provider_name,
          provider_msg_id: null,
          status: 'FAILED',
          error_class: result.errorClass,
          error_code: result.errorCode,
          error_message: result.errorMessage,
          latency_ms: result.latencyMs,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.db.insertAttempt(failedAttempt);
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attemptId,
          event_type: 'ATTEMPT_FAILED',
          channel,
          details: {
            attempt_number: attemptNumber,
            error_class: result.errorClass,
            error_code: result.errorCode,
            error_message: result.errorMessage,
          },
          occurred_at: nowIso,
        });

        stepIndex += 1;
        retryCount = 0;
        this.logFallbackIfNext(
          job.tenant_id,
          job.id,
          policy.steps,
          stepIndex - 1,
          result.errorClass,
          result.errorCode
        );
      }

      // All channels exhausted
      const doneIso = new Date().toISOString();
      this.db.updateJobState(job.id, {
        status: 'FAILED',
        current_step_index: stepIndex,
        current_retry: 0,
        next_retry_at: null,
        ack_deadline_at: null,
        failure_reason: 'ALL_CHANNELS_EXHAUSTED',
        completed_at: doneIso,
      });
      this.db.appendLog({
        job_id: job.id,
        event_type: 'FAILED',
        details: { reason: 'ALL_CHANNELS_EXHAUSTED' },
        occurred_at: doneIso,
      });
      this.enqueueOutboundWebhook(job.tenant_id, 'notification.failed', {
        notification_id: job.id,
        reason: 'ALL_CHANNELS_EXHAUSTED',
      });
    });
  }

  public async handleInboundWebhook(
    providerName: string,
    body: Record<string, unknown>
  ): Promise<{ matched: boolean; job_id?: string; action: string }> {
    const resolvedProvider = resolveInboundProvider(providerName);
    if (!resolvedProvider) {
      throw new ValidationError(`Unsupported webhook provider "${providerName}"`);
    }

    const providerMsgId = extractProviderMessageId(body);
    if (!providerMsgId) {
      throw new ValidationError('Missing provider message ID in webhook payload');
    }

    const attempt = this.db.getAttemptByProviderMsgId(providerMsgId);
    if (!attempt) {
      return { matched: false, action: 'UNMATCHED_PROVIDER_MSG_ID' };
    }

    if (attempt.channel !== resolvedProvider.channel) {
      throw new ValidationError(
        `Webhook provider "${providerName}" does not match attempt channel "${attempt.channel}"`,
        'PROVIDER_MISMATCH'
      );
    }

    const adapter = CHANNEL_ADAPTERS[attempt.channel];
    const receipt = adapter.parseWebhook(body);

    const payloadHash = crypto
      .createHash('sha256')
      .update(JSON.stringify(body))
      .digest('hex');
    const externalEventId = String(body['event_id'] ?? `${providerMsgId}:${receipt.status}`);
    const canonicalProvider = resolvedProvider.canonical;
    const isNewWebhook = this.db.recordWebhookEventIfNew({
      provider_name: canonicalProvider,
      external_event_id: externalEventId,
      provider_msg_id: providerMsgId,
      payload_hash: payloadHash,
    });
    if (!isNewWebhook) {
      return { matched: true, job_id: attempt.job_id, action: 'DUPLICATE_WEBHOOK_IGNORED' };
    }

    if (receipt.status === 'pending') {
      return { matched: true, job_id: attempt.job_id, action: 'NON_TERMINAL_IGNORED' };
    }

    let action = 'NO_OP';
    let shouldAdvance = false;

    const lease = await this.withJobLease(attempt.job_id, async () => {
      const job = this.db.getJob(attempt.job_id);
      const freshAttempt = this.db.getAttempt(attempt.id);
      if (!job || !freshAttempt) return;

      const nowIso = new Date().toISOString();

      if (receipt.status === 'delivered') {
        if (
          job.status === 'DELIVERED' ||
          job.status === 'FAILED' ||
          job.status === 'CANCELED' ||
          job.status === 'EXPIRED'
        ) {
          this.db.updateAttempt(attempt.id, { status: 'LATE_DELIVERED', updated_at: nowIso });
          this.db.appendLog({
            job_id: job.id,
            attempt_id: attempt.id,
            event_type: 'LATE_DELIVERY_IGNORED',
            channel: attempt.channel,
            details: { provider: providerName, provider_msg_id: providerMsgId, job_status: job.status },
            occurred_at: nowIso,
          });
          action = 'LATE_DELIVERED_GUARD';
          return;
        }

        this.clearAllJobTimers(job.id);
        if (attempt.provider_config_id) {
          this.breaker.recordSuccess(attempt.provider_config_id);
        }
        this.db.updateAttempt(attempt.id, { status: 'DELIVERED', updated_at: nowIso });
        this.db.updateJobState(job.id, {
          status: 'DELIVERED',
          delivered_channel: attempt.channel,
          next_retry_at: null,
          ack_deadline_at: null,
          last_error: null,
          completed_at: nowIso,
        });
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attempt.id,
          event_type: 'DELIVERED',
          channel: attempt.channel,
          details: { provider: providerName, provider_msg_id: providerMsgId, via: 'webhook' },
          occurred_at: nowIso,
        });
        this.enqueueOutboundWebhook(job.tenant_id, 'notification.delivered', {
          notification_id: job.id,
          channel: attempt.channel,
          provider_msg_id: providerMsgId,
        });
        action = 'MARKED_DELIVERED';
        return;
      }

      // Failure webhook (also resolves UNKNOWN attempts waiting for reconciliation)
      if (
        job.status === 'DELIVERED' ||
        job.status === 'FAILED' ||
        job.status === 'CANCELED' ||
        job.status === 'EXPIRED' ||
        (freshAttempt.status !== 'AWAITING_ACK' && freshAttempt.status !== 'UNKNOWN')
      ) {
        action = 'IGNORED_STALE_STATE';
        return;
      }

      this.clearTimer(`ack:${attempt.id}`);
      const errorClass: FailureClass = receipt.errorClass ?? 'PERMANENT_RECIPIENT';
      if (attempt.provider_config_id) {
        this.breaker.recordFailure(
          attempt.provider_config_id,
          errorClass === 'TRANSIENT' ||
            errorClass === 'PROVIDER_OUTAGE' ||
            errorClass === 'RATE_LIMITED'
        );
      }

      const policy = this.db.getPolicy(job.policy_id);
      const currentStep = policy?.steps[job.current_step_index];

      if (
        (errorClass === 'TRANSIENT' || errorClass === 'RATE_LIMITED') &&
        currentStep &&
        job.current_retry < currentStep.max_retries
      ) {
        const nextRetry = job.current_retry + 1;
        const capSec = Math.min(
          currentStep.max_backoff_sec,
          currentStep.base_delay_sec * Math.pow(2, nextRetry - 1)
        );
        const jitteredSec = Math.max(1, Math.round(capSec * (0.25 + 0.75 * Math.random())));
        const retryDelayMs = jitteredSec * this.timeScaleMs;
        const nextRetryIso = new Date(Date.now() + retryDelayMs).toISOString();

        this.db.updateAttempt(attempt.id, {
          status: 'RETRY_SCHEDULED',
          error_class: errorClass,
          error_code: receipt.errorCode ?? 'WEBHOOK_FAILED',
          error_message: receipt.errorMessage ?? 'Transient async failure reported by provider',
          updated_at: nowIso,
        });
        this.db.updateJobState(job.id, {
          status: 'RETRY_WAIT',
          current_retry: nextRetry,
          next_retry_at: nextRetryIso,
          ack_deadline_at: null,
          last_error: receipt.errorMessage ?? 'Transient async failure reported by provider',
        });
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attempt.id,
          event_type: 'RETRY_SCHEDULED',
          channel: attempt.channel,
          details: {
            provider: providerName,
            provider_msg_id: providerMsgId,
            next_retry: nextRetry,
            max_retries: currentStep.max_retries,
            delay_sec: jitteredSec,
            next_retry_at: nextRetryIso,
            error_code: receipt.errorCode,
          },
          occurred_at: nowIso,
        });
        this.scheduleTimer(`retry:${job.id}`, retryDelayMs, () => this.processJobStep(job.id));
        action = 'RETRY_SCHEDULED';
        return;
      }

      this.db.updateAttempt(attempt.id, {
        status: 'FAILED',
        error_class: errorClass,
        error_code: receipt.errorCode ?? 'WEBHOOK_FAILED',
        error_message: receipt.errorMessage ?? 'Async delivery failure reported by provider',
        updated_at: nowIso,
      });

      this.db.appendLog({
        job_id: job.id,
        attempt_id: attempt.id,
        event_type: 'WEBHOOK_FAILURE_RECEIVED',
        channel: attempt.channel,
        details: {
          provider: providerName,
          provider_msg_id: providerMsgId,
          error_class: errorClass,
          error_code: receipt.errorCode,
        },
        occurred_at: nowIso,
      });

      const nextStep = job.current_step_index + 1;
      if (policy) {
        this.logFallbackIfNext(
          job.tenant_id,
          job.id,
          policy.steps,
          job.current_step_index,
          errorClass,
          receipt.errorCode ?? 'WEBHOOK_FAILED'
        );
      }

      this.db.updateJobState(job.id, {
        status: 'QUEUED',
        current_step_index: nextStep,
        current_retry: 0,
        next_retry_at: null,
        ack_deadline_at: null,
        last_error: receipt.errorMessage ?? 'Async delivery failure reported by provider',
      });
      shouldAdvance = true;
      action = 'FALLBACK_TRIGGERED';
    });

    if (!lease.acquired) {
      // Allow provider webhook retry if we could not acquire the job lease this time
      this.db.deleteWebhookEvent(canonicalProvider, externalEventId);
      return { matched: true, job_id: attempt.job_id, action: 'LOCK_CONTENDED' };
    }

    if (shouldAdvance) {
      await this.processJobStep(attempt.job_id);
    }

    return { matched: true, job_id: attempt.job_id, action };
  }

  public async handleAckTimeout(jobId: string, attemptId: string): Promise<void> {
    let shouldAdvance = false;

    const lease = await this.withJobLease(jobId, async () => {
      const job = this.db.getJob(jobId);
      const attempt = this.db.getAttempt(attemptId);
      if (!job || !attempt) return;
      if (job.status !== 'AWAITING_ACK' || attempt.status !== 'AWAITING_ACK') return;

      const policy = this.db.getPolicy(job.policy_id);
      const nowIso = new Date().toISOString();

      if (policy && !policy.treat_unacked_as_failure) {
        if (attempt.provider_config_id) {
          this.breaker.recordSuccess(attempt.provider_config_id);
        }
        this.db.updateAttempt(attempt.id, { status: 'DELIVERED', updated_at: nowIso });
        this.db.updateJobState(job.id, {
          status: 'DELIVERED',
          delivered_channel: attempt.channel,
          next_retry_at: null,
          ack_deadline_at: null,
          completed_at: nowIso,
        });
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attempt.id,
          event_type: 'DELIVERED',
          channel: attempt.channel,
          details: { via: 'ack_timeout_assumed_delivered' },
          occurred_at: nowIso,
        });
        this.enqueueOutboundWebhook(job.tenant_id, 'notification.delivered', {
          notification_id: job.id,
          channel: attempt.channel,
          provider_msg_id: attempt.provider_msg_id,
          via: 'ack_timeout_assumed_delivered',
        });
        return;
      }

      if (attempt.provider_config_id) {
        this.breaker.recordFailure(attempt.provider_config_id, true);
      }

      this.db.updateAttempt(attempt.id, {
        status: 'TIMED_OUT',
        error_class: 'TRANSIENT',
        error_code: 'ACK_TIMEOUT',
        error_message: 'Delivery confirmation not received within ack_timeout_sec',
        updated_at: nowIso,
      });
      this.db.appendLog({
        job_id: job.id,
        attempt_id: attempt.id,
        event_type: 'ACK_TIMEOUT',
        channel: attempt.channel,
        details: { attempt_id: attempt.id },
        occurred_at: nowIso,
      });

      if (policy) {
        this.logFallbackIfNext(
          job.tenant_id,
          job.id,
          policy.steps,
          job.current_step_index,
          'TRANSIENT',
          'ACK_TIMEOUT'
        );
      }

      this.db.updateJobState(job.id, {
        status: 'QUEUED',
        current_step_index: job.current_step_index + 1,
        current_retry: 0,
        next_retry_at: null,
        ack_deadline_at: null,
        last_error: 'ACK_TIMEOUT',
      });
      shouldAdvance = true;
    });

    if (lease.acquired && shouldAdvance) {
      await this.processJobStep(jobId);
    }
  }

  public async reconcileJob(
    jobId: string,
    resolution: 'delivered' | 'failed',
    reason?: string
  ): Promise<NotificationJob> {
    let shouldAdvance = false;

    const lease = await this.withJobLease(jobId, async () => {
      const job = this.db.getJob(jobId);
      if (!job) {
        throw new NotFoundError(`Notification "${jobId}" not found`);
      }

      if (job.status !== 'RECONCILIATION_REQUIRED') {
        throw new ConflictError(`Notification is not awaiting reconciliation (status: ${job.status})`);
      }

      const attempt = this.db.getLatestAwaitingAttempt(job.id);
      const nowIso = new Date().toISOString();

      if (resolution === 'delivered') {
        const channel = attempt?.channel ?? null;
        if (attempt) {
          this.db.updateAttempt(attempt.id, { status: 'DELIVERED', updated_at: nowIso });
          if (attempt.provider_config_id) {
            this.breaker.recordSuccess(attempt.provider_config_id);
          }
        }
        this.db.updateJobState(job.id, {
          status: 'DELIVERED',
          delivered_channel: channel,
          last_error: null,
          completed_at: nowIso,
        });
        this.db.appendLog({
          job_id: job.id,
          attempt_id: attempt?.id ?? null,
          event_type: 'RECONCILED_DELIVERED',
          channel,
          details: { reason: reason ?? 'operator_reconciled' },
          occurred_at: nowIso,
        });
        this.enqueueOutboundWebhook(job.tenant_id, 'notification.delivered', {
          notification_id: job.id,
          channel,
          provider_msg_id: attempt?.provider_msg_id ?? null,
          via: 'reconciled',
        });
        return this.db.getJob(job.id)!;
      }

      if (attempt) {
        this.db.updateAttempt(attempt.id, {
          status: 'FAILED',
          error_message: reason ?? 'Reconciled as failed',
          updated_at: nowIso,
        });
      }
      const policy = this.db.getPolicy(job.policy_id);
      if (policy) {
        this.logFallbackIfNext(
          job.tenant_id,
          job.id,
          policy.steps,
          job.current_step_index,
          'UNKNOWN',
          'RECONCILED_FAILED'
        );
      }
      this.db.updateJobState(job.id, {
        status: 'QUEUED',
        current_step_index: job.current_step_index + 1,
        current_retry: 0,
        last_error: reason ?? 'Reconciled as failed',
      });
      shouldAdvance = true;
      return this.db.getJob(job.id)!;
    });

    if (!lease.acquired) {
      throw new ConflictError(`Notification "${jobId}" is currently locked by another worker`);
    }

    if (shouldAdvance) {
      await this.processJobStep(jobId);
      return this.db.getJob(jobId)!;
    }

    return lease.result;
  }

  private recordSkippedAttempt(
    jobId: string,
    stepOrder: number,
    channel: Channel,
    providerConfigId: string,
    providerName: string,
    reason: string
  ): void {
    const nowIso = new Date().toISOString();
    const attemptId = `att_${crypto.randomBytes(6).toString('hex')}`;
    this.db.insertAttempt({
      id: attemptId,
      job_id: jobId,
      step_order: stepOrder,
      attempt_number: 1,
      channel,
      provider_config_id: providerConfigId,
      provider_name: providerName,
      provider_msg_id: null,
      status: 'SKIPPED',
      error_class: reason === 'CIRCUIT_OPEN' ? 'PROVIDER_OUTAGE' : 'PERMANENT_RECIPIENT',
      error_code: reason,
      error_message: `Channel ${channel} skipped: ${reason}`,
      latency_ms: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });
    this.db.appendLog({
      job_id: jobId,
      attempt_id: attemptId,
      event_type: 'CHANNEL_SKIPPED',
      channel,
      details: { reason },
      occurred_at: nowIso,
    });
  }

  private logFallbackIfNext(
    tenantId: string,
    jobId: string,
    steps: Array<{ channel: Channel }>,
    failedStepIndex: number,
    reason: string,
    errorCode: string
  ): void {
    const fromChannel = steps[failedStepIndex]?.channel;
    const toChannel = steps[failedStepIndex + 1]?.channel;
    if (!fromChannel || !toChannel) return;

    this.db.appendLog({
      job_id: jobId,
      event_type: 'FALLBACK_TRIGGERED',
      channel: toChannel,
      details: {
        from_channel: fromChannel,
        to_channel: toChannel,
        reason,
        error_code: errorCode,
      },
    });

    this.enqueueOutboundWebhook(tenantId, 'notification.fallback_triggered', {
      notification_id: jobId,
      from_channel: fromChannel,
      to_channel: toChannel,
      reason,
      error_code: errorCode,
    });
  }

  private enqueueOutboundWebhook(
    tenantId: string,
    eventType: OutboundWebhookEvent['event_type'],
    data: Record<string, unknown>
  ): void {
    const tenant = this.db.getTenant(tenantId);
    const event: OutboundWebhookEvent = {
      event_id: `evt_${crypto.randomBytes(6).toString('hex')}`,
      event_type: eventType,
      timestamp: new Date().toISOString(),
      data,
    };

    const webhookUrl = tenant?.webhook_url ?? null;
    const secret = tenant?.webhook_secret ?? null;
    if (!this.onOutboundEvent && (!webhookUrl || !secret || secret === 'pingu_whsec_demo')) {
      return;
    }

    const task = this.deliverOutboundWebhook(tenantId, event, webhookUrl, secret).finally(() => {
      this.pendingWebhooks.delete(task);
    });
    this.pendingWebhooks.add(task);
  }

  private async deliverOutboundWebhook(
    tenantId: string,
    event: OutboundWebhookEvent,
    webhookUrl: string | null,
    secret: string | null
  ): Promise<void> {
    // Yield to ensure network I/O always runs outside job locks and DB leases
    await Promise.resolve();

    if (this.onOutboundEvent) {
      try {
        await this.onOutboundEvent(event);
      } catch {
        // Non-blocking outbound hook
      }
    }

    if (this.stopped || !webhookUrl || !secret || secret === 'pingu_whsec_demo') {
      return;
    }

    const controller = new AbortController();
    this.outboundAbortControllers.add(controller);
    const maxAttempts = 3;
    let attemptCount = 0;
    let lastHttpStatus: number | null = null;
    let lastError: string | null = null;
    let delivered = false;

    try {
      const check = await validateOutboundWebhookUrl(webhookUrl, { resolveDns: true });
      if (!check.ok) {
        lastError = check.reason ?? 'Blocked outbound URL';
      } else {
        const rawBody = JSON.stringify(event);
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (this.stopped || controller.signal.aborted) break;
          attemptCount = attempt;

          const unixTs = Math.floor(Date.now() / 1000);
          const sig = crypto
            .createHmac('sha256', secret)
            .update(`${unixTs}.${rawBody}`)
            .digest('hex');

          const signal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(this.outboundWebhookTimeoutMs),
          ]);

          try {
            const res = await this.outboundFetch(webhookUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-PINGU-Signature': `t=${unixTs},v1=${sig}`,
              },
              body: rawBody,
              redirect: 'error',
              signal,
            });
            lastHttpStatus = res.status;
            if (res.ok) {
              delivered = true;
              lastError = null;
              break;
            }
            lastError = `HTTP ${res.status}`;
            if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
              break;
            }
          } catch (err) {
            lastError = err instanceof Error ? err.message : String(err);
            if (this.stopped || controller.signal.aborted) {
              break;
            }
          }

          if (attempt < maxAttempts && !this.stopped && !controller.signal.aborted) {
            const delayMs = Math.max(10, Math.min(2000, attempt * Math.max(20, Math.round(this.timeScaleMs * 0.25))));
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, delayMs);
              controller.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  resolve();
                },
                { once: true }
              );
            });
          }
        }
      }
    } finally {
      this.outboundAbortControllers.delete(controller);
      if (!this.stopped) {
        try {
          this.db.recordOutboundWebhookDelivery({
            tenant_id: tenantId,
            event_id: event.event_id,
            event_type: event.event_type,
            target_url: webhookUrl,
            status: delivered ? 'DELIVERED' : 'FAILED',
            http_status: lastHttpStatus,
            attempt_count: Math.max(1, attemptCount),
            error_message: delivered ? null : lastError,
          });
        } catch {
          // Ignore if DB closed during shutdown
        }
      }
    }
  }
}
