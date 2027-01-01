import { useEffect, useState } from 'react';
import {
  pinguApi,
  type FallbackPolicy,
  type NotificationJob,
  type NotificationTemplate,
  type RecurringSchedule,
} from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export function SchedulingPage({
  jobs,
  schedules,
  policies,
  templates,
  defaultTimezone,
  onSelectJob,
  onRefresh,
  notify,
}: {
  jobs: NotificationJob[];
  schedules: RecurringSchedule[];
  policies: FallbackPolicy[];
  templates: NotificationTemplate[];
  defaultTimezone: string;
  onSelectJob: (id: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('Daily Appointment Digest');
  const [cron, setCron] = useState('0 9 * * *');
  const [timezone, setTimezone] = useState(defaultTimezone || 'UTC');
  const [policyId, setPolicyId] = useState(policies[0]?.id ?? 'pol_payment_alert');
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [email, setEmail] = useState('ops@example.com');
  const [phoneSms, setPhoneSms] = useState('+919876543210');

  useEffect(() => {
    if (policies.length > 0 && !policies.some((p) => p.id === policyId)) {
      setPolicyId(policies[0].id);
    }
  }, [policies, policyId]);

  const upcomingJobs = jobs.filter((j) => j.status === 'SCHEDULED');
  const expiredOrCanceled = jobs.filter((j) => j.status === 'EXPIRED' || j.status === 'CANCELED');

  const resetForm = () => {
    setEditingId(null);
    setName('Daily Appointment Digest');
    setCron('0 9 * * *');
    setTimezone(defaultTimezone || 'UTC');
    setPolicyId(policies[0]?.id ?? 'pol_payment_alert');
    setTemplateId(templates[0]?.id ?? '');
    setEmail('ops@example.com');
    setPhoneSms('+919876543210');
  };

  const startEdit = (sch: RecurringSchedule) => {
    setEditingId(sch.id);
    setName(sch.name);
    setCron(sch.cron_expression);
    setTimezone(sch.timezone);
    setPolicyId(sch.policy_id);
    setTemplateId(sch.template_id ?? '');
    setEmail(sch.recipient.email ?? '');
    setPhoneSms(sch.recipient.phone_sms ?? sch.recipient.phone_whatsapp ?? '');
  };

  const handleSubmitSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    const payload = {
      name,
      cron_expression: cron,
      timezone,
      policy_id: policyId,
      template_id: templateId || null,
      recipient: {
        email: email || undefined,
        phone_sms: phoneSms || undefined,
        phone_whatsapp: phoneSms || undefined,
      },
      variables: { customer_name: 'Team', amount: 'INR 1,000', reference: 'CRON' },
    };
    try {
      if (editingId) {
        await pinguApi.updateSchedule(editingId, payload);
        notify('success', `Recurring schedule "${name}" updated.`);
        resetForm();
      } else {
        await pinguApi.createSchedule(payload);
        notify('success', `Recurring schedule "${name}" created.`);
      }
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleReschedule = async (job: NotificationJob) => {
    const plus10Min = new Date(Date.now() + 10 * 60_000).toISOString();
    try {
      await pinguApi.rescheduleNotification(job.id, plus10Min);
      notify('success', `Rescheduled ${job.id} to +10 minutes from now.`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="grid-asymmetric">
      <section className="card">
        <div className="section-header">
          <h3>{editingId ? 'Edit Recurring Schedule' : 'Create Recurring Schedule'}</h3>
        </div>
        <form onSubmit={handleSubmitSchedule}>
          <div className="form-group">
            <label htmlFor="sch-name">Schedule Name</label>
            <input id="sch-name" value={name} onChange={(e) => setName(e.target.value)} required />
          </div>
          <div className="row-2">
            <div className="form-group">
              <label htmlFor="sch-cron">Cron Expression (5-field)</label>
              <input id="sch-cron" value={cron} onChange={(e) => setCron(e.target.value)} required />
            </div>
            <div className="form-group">
              <label htmlFor="sch-tz">Timezone (IANA)</label>
              <input id="sch-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} required />
            </div>
          </div>
          <div className="form-group">
            <label htmlFor="sch-policy">Fallback Policy</label>
            <select id="sch-policy" value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
              {policies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
          <div className="form-group">
            <label htmlFor="sch-tpl">Template</label>
            <select id="sch-tpl" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
              <option value="">None</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
          <div className="row-2">
            <div className="form-group">
              <label htmlFor="sch-email">Recipient Email</label>
              <input id="sch-email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="form-group">
              <label htmlFor="sch-phone">Recipient Phone</label>
              <input id="sch-phone" value={phoneSms} onChange={(e) => setPhoneSms(e.target.value)} />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" type="submit" style={{ flex: 1 }}>
              {editingId ? 'Save Changes' : 'Create Recurring Schedule'}
            </button>
            {editingId && (
              <button className="btn btn-ghost" type="button" onClick={resetForm}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <section className="card">
          <div className="section-header">
            <h3>Recurring Cron Schedules ({schedules.length})</h3>
          </div>
          {schedules.length === 0 ? (
            <EmptyState message="No recurring schedules configured." />
          ) : (
            <div className="timeline-list">
              {schedules.map((sch) => (
                <div
                  key={sch.id}
                  className="timeline-item"
                  style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
                >
                  <div>
                    <strong>{sch.name}</strong>
                    <div className="kpi-sub mono">
                      cron: {sch.cron_expression} ({sch.timezone}) · next:{' '}
                      {new Date(sch.next_run_at).toLocaleString()}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                    <StatusBadge status={sch.status} />
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => startEdit(sch)}
                    >
                      Edit
                    </button>
                    {sch.status === 'ACTIVE' ? (
                      <button
                        className="btn btn-sm btn-ghost"
                        onClick={() =>
                          void pinguApi
                            .pauseSchedule(sch.id)
                            .then(() => {
                              notify('info', `Paused "${sch.name}"`);
                              return onRefresh();
                            })
                            .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                        }
                      >
                        Pause
                      </button>
                    ) : (
                      <button
                        className="btn btn-sm"
                        onClick={() =>
                          void pinguApi
                            .resumeSchedule(sch.id)
                            .then(() => {
                              notify('success', `Resumed "${sch.name}"`);
                              return onRefresh();
                            })
                            .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                        }
                      >
                        Resume
                      </button>
                    )}
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() =>
                        void pinguApi
                          .deleteSchedule(sch.id)
                          .then(() => {
                            if (editingId === sch.id) resetForm();
                            notify('info', `Deleted "${sch.name}"`);
                            return onRefresh();
                          })
                          .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                      }
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Upcoming One-Time Scheduled Notifications ({upcomingJobs.length})</h3>
          </div>
          {upcomingJobs.length === 0 ? (
            <EmptyState message="No pending scheduled notifications." />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Scheduled For</th>
                    <th>Timezone</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {upcomingJobs.map((j) => (
                    <tr key={j.id} className="clickable">
                      <td className="mono">
                        <button
                          type="button"
                          className="table-link-btn mono"
                          onClick={() => onSelectJob(j.id)}
                        >
                          {j.id}
                        </button>
                      </td>
                      <td>{new Date(j.scheduled_at).toLocaleString()}</td>
                      <td>{j.recipient.timezone ?? 'UTC'}</td>
                      <td style={{ display: 'flex', gap: 6 }}>
                        <button
                          className="btn btn-sm btn-ghost"
                          onClick={() => void handleReschedule(j)}
                        >
                          +10m
                        </button>
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={() => {
                            void pinguApi
                              .cancelNotification(j.id)
                              .then(() => {
                                notify('info', `Canceled ${j.id}`);
                                return onRefresh();
                              })
                              .catch((err) => notify('error', err instanceof Error ? err.message : String(err)));
                          }}
                        >
                          Cancel
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Expired &amp; Canceled History ({expiredOrCanceled.length})</h3>
          </div>
          {expiredOrCanceled.length === 0 ? (
            <EmptyState message="No expired or canceled jobs." />
          ) : (
            <div className="timeline-list">
              {expiredOrCanceled.slice(0, 6).map((j) => (
                <button
                  key={j.id}
                  type="button"
                  className="timeline-item row-action-btn"
                  style={{ display: 'flex', justifyContent: 'space-between' }}
                  onClick={() => onSelectJob(j.id)}
                >
                  <span className="mono">{j.id}</span>
                  <StatusBadge status={j.status} />
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
