import { pinguApi, type FallbackPolicy, type NotificationJob } from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export function NotificationDetailsPage({
  job,
  policies,
  onBack,
  onRefresh,
  notify,
}: {
  job: NotificationJob | null;
  policies: FallbackPolicy[];
  onBack: () => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  if (!job) {
    return (
      <div className="card">
        <EmptyState message="Select a notification from Dashboard or Notifications to inspect its full delivery timeline." />
        <div style={{ textAlign: 'center' }}>
          <button className="btn btn-ghost" onClick={onBack}>
            Back to Notifications
          </button>
        </div>
      </div>
    );
  }

  const policy = policies.find((p) => p.id === job.policy_id);
  const attempts = job.attempts ?? [];
  const timeline = job.timeline ?? [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <button className="btn btn-sm btn-ghost" onClick={onBack}>
          ← Back to Notifications
        </button>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            className="btn btn-sm btn-ghost"
            onClick={() =>
              void pinguApi
                .duplicateNotification(job.id)
                .then((res) => {
                  notify('success', `Duplicated as ${res.notification_id}`);
                  return onRefresh();
                })
                .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
            }
          >
            Duplicate
          </button>
          {(job.status === 'SCHEDULED' || job.status === 'QUEUED' || job.status === 'RETRY_WAIT') && (
            <button
              className="btn btn-sm btn-danger"
              onClick={() =>
                void pinguApi
                  .cancelNotification(job.id)
                  .then(() => {
                    notify('info', `Notification ${job.id} canceled`);
                    return onRefresh();
                  })
                  .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
              }
            >
              Cancel Notification
            </button>
          )}
          {job.status === 'RECONCILIATION_REQUIRED' && (
            <>
              <button
                className="btn btn-sm"
                onClick={() =>
                  void pinguApi
                    .reconcileNotification(job.id, 'delivered', 'Confirmed delivered via operator')
                    .then(() => {
                      notify('success', 'Marked as DELIVERED');
                      return onRefresh();
                    })
                    .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                }
              >
                Reconcile: Delivered
              </button>
              <button
                className="btn btn-sm btn-danger"
                onClick={() =>
                  void pinguApi
                    .reconcileNotification(job.id, 'failed', 'Confirmed failed; advance fallback')
                    .then(() => {
                      notify('info', 'Reconciled as FAILED — advancing fallback');
                      return onRefresh();
                    })
                    .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                }
              >
                Reconcile: Failed (Fallback)
              </button>
            </>
          )}
        </div>
      </div>

      {/* Metadata Summary */}
      <section className="card">
        <div className="section-header">
          <div>
            <div className="kpi-label">Notification ID</div>
            <div className="mono" style={{ fontSize: '1.05rem', fontWeight: 700 }}>
              {job.id}
            </div>
          </div>
          <StatusBadge status={job.status} />
        </div>

        <div className="kpi-grid" style={{ marginBottom: 0 }}>
          <div>
            <div className="kpi-label">Recipient</div>
            <div style={{ fontSize: '0.86rem', marginTop: 4 }}>
              <div>Email: {job.recipient.email ?? '—'}</div>
              <div>SMS: {job.recipient.phone_sms ?? '—'}</div>
              <div>WhatsApp: {job.recipient.phone_whatsapp ?? '—'}</div>
            </div>
          </div>
          <div>
            <div className="kpi-label">Policy &amp; Channel</div>
            <div style={{ fontSize: '0.86rem', marginTop: 4 }}>
              <div>Policy: {policy?.name ?? job.policy_id}</div>
              <div>
                Delivered via:{' '}
                <strong>{job.delivered_channel ? job.delivered_channel.toUpperCase() : '—'}</strong>
              </div>
              <div>
                Step #{job.current_step_index + 1} · Retry #{job.current_retry}
              </div>
            </div>
          </div>
          <div>
            <div className="kpi-label">Timestamps</div>
            <div style={{ fontSize: '0.86rem', marginTop: 4 }}>
              <div>Created: {new Date(job.created_at).toLocaleString()}</div>
              <div>Scheduled: {new Date(job.scheduled_at).toLocaleString()}</div>
              <div>
                Completed: {job.completed_at ? new Date(job.completed_at).toLocaleString() : '—'}
              </div>
            </div>
          </div>
          <div>
            <div className="kpi-label">Outcome / Last Error</div>
            <div style={{ fontSize: '0.86rem', marginTop: 4 }}>
              <div>Failure Reason: {job.failure_reason ?? '—'}</div>
              <div style={{ color: job.last_error ? 'var(--red)' : 'var(--muted)' }}>
                {job.last_error ?? 'No active errors'}
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="grid-2">
        {/* Attempt History */}
        <section className="card">
          <div className="section-header">
            <h3>Delivery Attempts ({attempts.length})</h3>
          </div>
          {attempts.length === 0 ? (
            <EmptyState message="No delivery attempts executed yet." />
          ) : (
            <div className="timeline-list">
              {attempts.map((att) => (
                <div key={att.id} className="timeline-item">
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                    <strong>
                      Step {att.step_order + 1} · {att.channel.toUpperCase()} (
                      {att.provider_name ?? 'n/a'}) · Attempt #{att.attempt_number}
                    </strong>
                    <StatusBadge status={att.status} />
                  </div>
                  <div className="kpi-sub mono" style={{ marginTop: 4 }}>
                    {new Date(att.created_at).toLocaleTimeString()} · latency: {att.latency_ms ?? 0}ms
                    {att.provider_msg_id ? ` · msg_id: ${att.provider_msg_id}` : ''}
                  </div>
                  {att.error_message && (
                    <div style={{ color: 'var(--red)', fontSize: '0.82rem', marginTop: 6 }}>
                      [{att.error_class} / {att.error_code}] {att.error_message}
                    </div>
                  )}
                  {att.status === 'AWAITING_ACK' && att.provider_msg_id && (
                    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          void pinguApi
                            .sendInboundWebhook(att.provider_name ?? att.channel, {
                              provider_msg_id: att.provider_msg_id!,
                              status: 'delivered',
                            })
                            .then(() => {
                              notify('success', 'Simulated delivery webhook received');
                              return onRefresh();
                            })
                            .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                        }
                      >
                        Simulate Delivered Webhook
                      </button>
                      <button
                        className="btn btn-sm btn-danger"
                        onClick={() =>
                          void pinguApi
                            .sendInboundWebhook(att.provider_name ?? att.channel, {
                              provider_msg_id: att.provider_msg_id!,
                              status: 'failed',
                              error_class: 'PERMANENT_RECIPIENT',
                              error_code: 'CARRIER_REJECTED',
                              error_message: 'Simulated async failure',
                            })
                            .then(() => {
                              notify('info', 'Simulated failure webhook triggered fallback');
                              return onRefresh();
                            })
                            .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                        }
                      >
                        Simulate Failed Webhook
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Visual Lifecycle Timeline */}
        <section className="card">
          <div className="section-header">
            <h3>Lifecycle Timeline ({timeline.length})</h3>
          </div>
          {timeline.length === 0 ? (
            <EmptyState message="No lifecycle events recorded yet." />
          ) : (
            <div className="timeline-list">
              {timeline.map((ev) => (
                <div key={ev.id} className="timeline-item">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <StatusBadge status={ev.event_type} />
                      {ev.channel && (
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {ev.channel.toUpperCase()}
                        </span>
                      )}
                    </div>
                    <span className="kpi-sub">{new Date(ev.occurred_at).toLocaleTimeString()}</span>
                  </div>
                  {Object.keys(ev.details).length > 0 && (
                    <div className="mono kpi-sub" style={{ marginTop: 6, wordBreak: 'break-word' }}>
                      {JSON.stringify(ev.details)}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
