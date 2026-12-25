import { useCallback, useEffect, useState } from 'react';
import {
  pinguApi,
  type AnalyticsSummary,
  type Channel,
  type DeliveryLog,
  type FallbackPolicy,
  type NotificationJob,
  type NotificationTemplate,
  type ProviderHealth,
  type RecurringSchedule,
  type SimulationMode,
} from './api.ts';

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'DELIVERED':
    case 'CLOSED':
    case 'ACTIVE':
      return 'badge badge-green';
    case 'SCHEDULED':
    case 'QUEUED':
    case 'DISPATCHING':
      return 'badge badge-blue';
    case 'RETRY_WAIT':
    case 'RETRY_SCHEDULED':
    case 'AWAITING_ACK':
    case 'HALF_OPEN':
    case 'PAUSED':
      return 'badge badge-yellow';
    case 'FAILED':
    case 'EXPIRED':
    case 'TIMED_OUT':
    case 'OPEN':
      return 'badge badge-red';
    case 'LATE_DELIVERED':
      return 'badge badge-purple';
    default:
      return 'badge badge-muted';
  }
}

export default function App() {
  const [tab, setTab] = useState<'dashboard' | 'policies' | 'logs'>('dashboard');
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  const [policies, setPolicies] = useState<FallbackPolicy[]>([]);
  const [templates, setTemplates] = useState<NotificationTemplate[]>([]);
  const [jobs, setJobs] = useState<NotificationJob[]>([]);
  const [selectedJob, setSelectedJob] = useState<NotificationJob | null>(null);
  const [schedules, setSchedules] = useState<RecurringSchedule[]>([]);
  const [logs, setLogs] = useState<DeliveryLog[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Dispatch form state
  const [policyId, setPolicyId] = useState('pol_payment_alert');
  const [templateId, setTemplateId] = useState('tpl_payment_alert');
  const [email, setEmail] = useState('alex@example.com');
  const [phoneSms, setPhoneSms] = useState('+919876543210');
  const [phoneWa, setPhoneWa] = useState('+919876543210');
  const [optOuts, setOptOuts] = useState<Channel[]>([]);
  const [delaySeconds, setDelaySeconds] = useState<number>(0);
  const [customerName, setCustomerName] = useState('Alex');
  const [amount, setAmount] = useState('INR 2,499');
  const [reference, setReference] = useState('INV-2026-441');
  const [submitting, setSubmitting] = useState(false);

  // Policy builder state
  const [newPolicyName, setNewPolicyName] = useState('');
  const [newPolicyChain, setNewPolicyChain] = useState('sms,email,whatsapp');

  // Recurring schedule builder state
  const [schedName, setSchedName] = useState('Daily Morning Payment Check');
  const [schedCron, setSchedCron] = useState('0 9 * * *');

  // Log filters
  const [logChannelFilter, setLogChannelFilter] = useState('');

  const refreshAll = useCallback(async () => {
    try {
      const [an, pr, po, tp, jb, sc, lg] = await Promise.all([
        pinguApi.getAnalytics(),
        pinguApi.listProviders(),
        pinguApi.listPolicies(),
        pinguApi.listTemplates(),
        pinguApi.listJobs(),
        pinguApi.listSchedules(),
        pinguApi.listLogs({ channel: logChannelFilter || undefined }),
      ]);
      setAnalytics(an);
      setProviders(pr.items);
      setPolicies(po.items);
      setTemplates(tp.items);
      setJobs(jb.items);
      setSchedules(sc.items);
      setLogs(lg.items);

      if (selectedJob) {
        const fresh = await pinguApi.getJob(selectedJob.id);
        setSelectedJob(fresh);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [logChannelFilter, selectedJob?.id]);

  useEffect(() => {
    void refreshAll();
    const timer = setInterval(() => void refreshAll(), 2000);
    return () => clearInterval(timer);
  }, [refreshAll]);

  const applyPreset = (preset: 'healthy' | 'wa_fail' | 'retry_recover' | 'all_fail' | 'scheduled') => {
    setErrorMsg(null);
    if (preset === 'healthy') {
      setPolicyId('pol_payment_alert');
      setPhoneWa('+919876543210');
      setPhoneSms('+919876543210');
      setEmail('alex@example.com');
      setOptOuts([]);
      setDelaySeconds(0);
    } else if (preset === 'wa_fail') {
      setPolicyId('pol_payment_alert');
      setPhoneWa('+919876540001'); // triggers 131026 WhatsApp not registered
      setPhoneSms('+919876543210');
      setEmail('alex@example.com');
      setOptOuts([]);
      setDelaySeconds(0);
    } else if (preset === 'retry_recover') {
      setPolicyId('pol_appointment_reminder');
      setEmail('retry.alex@example.com'); // fails transiently on attempt 1, succeeds on attempt 2
      setPhoneSms('+919876543210');
      setPhoneWa('+919876543210');
      setOptOuts([]);
      setDelaySeconds(0);
    } else if (preset === 'all_fail') {
      setPolicyId('pol_payment_alert');
      setPhoneWa('+919876540001');
      setPhoneSms('+919876540002');
      setEmail('bounce@example.com');
      setOptOuts([]);
      setDelaySeconds(0);
    } else if (preset === 'scheduled') {
      setPolicyId('pol_emergency_alert');
      setPhoneWa('+919876543210');
      setPhoneSms('+919876543210');
      setEmail('alex@example.com');
      setOptOuts([]);
      setDelaySeconds(10);
    }
  };

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const scheduledAt =
        delaySeconds > 0 ? new Date(Date.now() + delaySeconds * 1000).toISOString() : null;
      const res = await pinguApi.scheduleNotification({
        policy_id: policyId,
        template_id: templateId || null,
        scheduled_at: scheduledAt,
        recipient: {
          email: email || undefined,
          phone_sms: phoneSms || undefined,
          phone_whatsapp: phoneWa || undefined,
          opt_outs: optOuts,
        },
        variables: {
          customer_name: customerName,
          amount,
          reference,
          due_date: '2026-12-30',
          event_name: 'Dental Checkup',
          date_time: 'Tomorrow 10:00 AM',
          location: 'City Clinic',
          headline: 'Scheduled Maintenance Notice',
          details: 'Services will be briefly unavailable at 02:00 UTC.',
        },
      });
      await refreshAll();
      const detail = await pinguApi.getJob(res.notification_id);
      setSelectedJob(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleOptOut = (ch: Channel) => {
    setOptOuts((prev) => (prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]));
  };

  const handleProviderSimChange = async (providerId: string, mode: SimulationMode) => {
    setErrorMsg(null);
    try {
      await pinguApi.setProviderSimulation(providerId, mode);
      await refreshAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreatePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPolicyName.trim()) return;
    const channels = newPolicyChain
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is Channel => s === 'whatsapp' || s === 'sms' || s === 'email');
    if (channels.length === 0) {
      setErrorMsg('Provide at least one valid channel (whatsapp, sms, email)');
      return;
    }
    try {
      await pinguApi.createPolicy({
        name: newPolicyName.trim(),
        priority: 'HIGH',
        treat_unacked_as_failure: true,
        steps: channels.map((ch) => ({
          channel: ch,
          max_retries: 2,
          base_delay_sec: 2,
          max_backoff_sec: 10,
          ack_timeout_sec: 15,
        })),
      });
      setNewPolicyName('');
      await refreshAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await pinguApi.createSchedule({
        name: schedName,
        policy_id: policyId,
        template_id: templateId || null,
        cron_expression: schedCron,
        timezone: 'UTC',
        recipient: {
          email: email || undefined,
          phone_sms: phoneSms || undefined,
          phone_whatsapp: phoneWa || undefined,
        },
        variables: { customer_name: customerName, amount, reference, due_date: '2026-12-30' },
      });
      await refreshAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <h1>
            PINGU <span className="badge badge-blue">Fallback Engine v1.0</span>
          </h1>
          <p>Scheduled Multi-Channel Notification Orchestrator (WhatsApp · SMS · Email)</p>
        </div>
        <nav className="nav-tabs">
          <button
            className={`tab-btn ${tab === 'dashboard' ? 'active' : ''}`}
            onClick={() => setTab('dashboard')}
          >
            Dashboard &amp; Dispatch
          </button>
          <button
            className={`tab-btn ${tab === 'policies' ? 'active' : ''}`}
            onClick={() => setTab('policies')}
          >
            Policies &amp; Schedules
          </button>
          <button
            className={`tab-btn ${tab === 'logs' ? 'active' : ''}`}
            onClick={() => setTab('logs')}
          >
            Audit Logs ({logs.length})
          </button>
        </nav>
      </header>

      {errorMsg && <div className="error-banner">{errorMsg}</div>}

      {/* KPI Summary */}
      <section className="kpi-grid">
        <div className="card">
          <div className="kpi-label">Total Notifications</div>
          <div className="kpi-value">{analytics?.total_jobs ?? 0}</div>
          <div className="kpi-sub">
            Delivered: {analytics?.delivered_count ?? 0} · Failed: {analytics?.failed_count ?? 0}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Delivery Success Rate</div>
          <div className="kpi-value">{analytics?.delivery_success_rate_pct ?? 100}%</div>
          <div className="kpi-sub">Across completed notifications</div>
        </div>
        <div className="card">
          <div className="kpi-label">Fallback Rescued</div>
          <div className="kpi-value">{analytics?.fallback_rescued_count ?? 0}</div>
          <div className="kpi-sub">
            {analytics?.fallback_recovery_rate_pct ?? 0}% of deliveries saved via fallback
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Channel Breakdown</div>
          <div className="kpi-value" style={{ fontSize: '1.05rem', marginTop: 10 }}>
            WA: {analytics?.delivered_by_channel.whatsapp ?? 0} · SMS:{' '}
            {analytics?.delivered_by_channel.sms ?? 0} · Email:{' '}
            {analytics?.delivered_by_channel.email ?? 0}
          </div>
          <div className="kpi-sub">Final channel of delivery</div>
        </div>
      </section>

      {/* Provider Health & Fault Injection */}
      <section className="card" style={{ marginBottom: 20 }}>
        <div className="section-title">
          <span>Channel Providers &amp; Circuit Breakers (Fault Injection)</span>
          <span className="kpi-sub">Simulate provider outages or transient failures live</span>
        </div>
        <div className="provider-grid">
          {providers.map((p) => (
            <div key={p.provider_config_id} className="provider-card">
              <div className="provider-head">
                <strong>
                  {p.channel.toUpperCase()} ({p.provider_name})
                </strong>
                <span className={statusBadgeClass(p.circuit_state)}>
                  Circuit: {p.circuit_state}
                </span>
              </div>
              <div className="kpi-sub">
                Consecutive failures: {p.consecutive_failures} · Error rate:{' '}
                {Math.round(p.recent_error_rate * 100)}%
              </div>
              <div>
                <label>Simulation Mode</label>
                <select
                  value={p.simulation_mode}
                  onChange={(e) =>
                    void handleProviderSimChange(
                      p.provider_config_id,
                      e.target.value as SimulationMode
                    )
                  }
                >
                  <option value="NORMAL">NORMAL (Healthy)</option>
                  <option value="TRANSIENT_ERROR">TRANSIENT_ERROR (429/503 Retry)</option>
                  <option value="PROVIDER_OUTAGE">PROVIDER_OUTAGE (Circuit OPEN)</option>
                  <option value="PERMANENT_ERROR">PERMANENT_ERROR (Instant Fallback)</option>
                  <option value="ASYNC_TIMEOUT">ASYNC_TIMEOUT (Await Webhook / Timeout)</option>
                </select>
              </div>
            </div>
          ))}
        </div>
      </section>

      {tab === 'dashboard' && (
        <div className="main-grid">
          {/* Left: Schedule / Send Form */}
          <section className="card">
            <div className="section-title">Schedule / Send Notification</div>

            <div className="preset-strip">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => applyPreset('healthy')}
              >
                Healthy Send
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => applyPreset('wa_fail')}
              >
                WA 131026 → SMS
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => applyPreset('retry_recover')}
              >
                Transient Retry
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => applyPreset('scheduled')}
              >
                Delay +10s
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => applyPreset('all_fail')}
              >
                All Fail
              </button>
            </div>

            <form onSubmit={handleDispatch}>
              <div className="form-group">
                <label>Fallback Policy</label>
                <select value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
                  {policies.map((pol) => (
                    <option key={pol.id} value={pol.id}>
                      {pol.name} [{pol.steps.map((s) => s.channel).join(' → ')}]
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-group">
                <label>Template</label>
                <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                  {templates.map((tpl) => (
                    <option key={tpl.id} value={tpl.id}>
                      {tpl.name}
                    </option>
                  ))}
                </select>
              </div>

              <div className="row-2">
                <div className="form-group">
                  <label>WhatsApp Phone</label>
                  <input value={phoneWa} onChange={(e) => setPhoneWa(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>SMS Phone</label>
                  <input value={phoneSms} onChange={(e) => setPhoneSms(e.target.value)} />
                </div>
              </div>

              <div className="form-group">
                <label>Email Address</label>
                <input value={email} onChange={(e) => setEmail(e.target.value)} />
              </div>

              <div className="form-group">
                <label>Recipient Channel Opt-Outs</label>
                <div className="checkbox-row">
                  {(['whatsapp', 'sms', 'email'] as Channel[]).map((ch) => (
                    <label key={ch}>
                      <input
                        type="checkbox"
                        checked={optOuts.includes(ch)}
                        onChange={() => handleToggleOptOut(ch)}
                      />
                      {ch}
                    </label>
                  ))}
                </div>
              </div>

              <div className="row-2">
                <div className="form-group">
                  <label>Customer Name</label>
                  <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Schedule Delay (sec)</label>
                  <input
                    type="number"
                    min={0}
                    value={delaySeconds}
                    onChange={(e) => setDelaySeconds(Number(e.target.value))}
                  />
                </div>
              </div>

              <div className="row-2">
                <div className="form-group">
                  <label>Amount</label>
                  <input value={amount} onChange={(e) => setAmount(e.target.value)} />
                </div>
                <div className="form-group">
                  <label>Reference</label>
                  <input value={reference} onChange={(e) => setReference(e.target.value)} />
                </div>
              </div>

              <button className="btn" type="submit" disabled={submitting} style={{ width: '100%' }}>
                {submitting
                  ? 'Dispatching...'
                  : delaySeconds > 0
                    ? `Schedule in ${delaySeconds}s`
                    : 'Send Notification Now'}
              </button>
            </form>
          </section>

          {/* Right: Notifications Table + Inspector */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <section className="card">
              <div className="section-title">
                <span>Recent Notification Jobs</span>
                <button className="btn btn-sm btn-ghost" onClick={() => void refreshAll()}>
                  Refresh
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Status</th>
                      <th>Delivered Via</th>
                      <th>Step</th>
                      <th>Scheduled</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {jobs.length === 0 && (
                      <tr>
                        <td colSpan={6} style={{ color: 'var(--muted)' }}>
                          No notifications yet. Use the form on the left to dispatch or schedule one.
                        </td>
                      </tr>
                    )}
                    {jobs.map((job) => (
                      <tr
                        key={job.id}
                        className={`clickable ${selectedJob?.id === job.id ? 'selected-row' : ''}`}
                        onClick={() => void pinguApi.getJob(job.id).then(setSelectedJob)}
                      >
                        <td className="mono">{job.id}</td>
                        <td>
                          <span className={statusBadgeClass(job.status)}>{job.status}</span>
                        </td>
                        <td>{job.delivered_channel ? job.delivered_channel.toUpperCase() : '—'}</td>
                        <td>Step #{job.current_step_index + 1}</td>
                        <td>{new Date(job.scheduled_at).toLocaleTimeString()}</td>
                        <td>
                          {job.status === 'SCHEDULED' && (
                            <button
                              className="btn btn-sm btn-danger"
                              onClick={(e) => {
                                e.stopPropagation();
                                void pinguApi.cancelNotification(job.id).then(() => refreshAll());
                              }}
                            >
                              Cancel
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            {selectedJob && (
              <section className="card">
                <div className="section-title">
                  <span>
                    Inspector: <span className="mono">{selectedJob.id}</span>
                  </span>
                  <span className={statusBadgeClass(selectedJob.status)}>{selectedJob.status}</span>
                </div>

                <h4 style={{ margin: '8px 0 6px', fontSize: '0.88rem', color: 'var(--muted)' }}>
                  Delivery Attempts ({selectedJob.attempts?.length ?? 0})
                </h4>
                <div className="timeline-list">
                  {(selectedJob.attempts ?? []).map((att) => (
                    <div key={att.id} className="timeline-item">
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                        <strong>
                          Step {att.step_order + 1} · {att.channel.toUpperCase()} (
                          {att.provider_name ?? 'n/a'}) · Attempt #{att.attempt_number}
                        </strong>
                        <span className={statusBadgeClass(att.status)}>{att.status}</span>
                      </div>
                      {att.error_message && (
                        <div style={{ color: '#fca5a5', marginTop: 4 }}>
                          [{att.error_class} / {att.error_code}] {att.error_message}
                        </div>
                      )}
                      {att.provider_msg_id && (
                        <div className="kpi-sub mono">msg_id: {att.provider_msg_id}</div>
                      )}
                      {att.status === 'AWAITING_ACK' && att.provider_msg_id && (
                        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                          <button
                            className="btn btn-sm"
                            onClick={() =>
                              void pinguApi
                                .sendInboundWebhook(att.provider_name ?? att.channel, {
                                  provider_msg_id: att.provider_msg_id!,
                                  status: 'delivered',
                                })
                                .then(() => refreshAll())
                            }
                          >
                            Simulate Webhook: Delivered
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
                                  error_message: 'Simulated async carrier failure',
                                })
                                .then(() => refreshAll())
                            }
                          >
                            Simulate Webhook: Failed (Fallback)
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <h4 style={{ margin: '14px 0 6px', fontSize: '0.88rem', color: 'var(--muted)' }}>
                  Lifecycle Timeline ({selectedJob.timeline?.length ?? 0})
                </h4>
                <div className="timeline-list">
                  {(selectedJob.timeline ?? []).map((ev) => (
                    <div key={ev.id} className="timeline-item">
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <strong>
                          {ev.event_type} {ev.channel ? `(${ev.channel.toUpperCase()})` : ''}
                        </strong>
                        <span className="kpi-sub">
                          {new Date(ev.occurred_at).toLocaleTimeString()}
                        </span>
                      </div>
                      {Object.keys(ev.details).length > 0 && (
                        <div className="mono kpi-sub" style={{ marginTop: 3 }}>
                          {JSON.stringify(ev.details)}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>
      )}

      {tab === 'policies' && (
        <div className="main-grid">
          <section className="card">
            <div className="section-title">Create Custom Fallback Policy</div>
            <form onSubmit={handleCreatePolicy}>
              <div className="form-group">
                <label>Policy Name</label>
                <input
                  placeholder="e.g. Billing Escalation"
                  value={newPolicyName}
                  onChange={(e) => setNewPolicyName(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label>Ordered Channel Chain (comma-separated)</label>
                <input
                  placeholder="whatsapp,sms,email"
                  value={newPolicyChain}
                  onChange={(e) => setNewPolicyChain(e.target.value)}
                />
              </div>
              <button className="btn" type="submit">
                Create Policy
              </button>
            </form>

            <hr style={{ borderColor: 'var(--border)', margin: '20px 0' }} />

            <div className="section-title">Create Recurring Cron Schedule</div>
            <form onSubmit={handleCreateSchedule}>
              <div className="form-group">
                <label>Schedule Name</label>
                <input value={schedName} onChange={(e) => setSchedName(e.target.value)} />
              </div>
              <div className="form-group">
                <label>Cron Expression (UTC, e.g. */5 * * * * or 0 9 * * *)</label>
                <input value={schedCron} onChange={(e) => setSchedCron(e.target.value)} />
              </div>
              <button className="btn" type="submit">
                Add Recurring Schedule
              </button>
            </form>
          </section>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <section className="card">
              <div className="section-title">Configured Fallback Policies</div>
              <div className="timeline-list">
                {policies.map((pol) => (
                  <div key={pol.id} className="timeline-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <strong>{pol.name}</strong>
                      <span className="badge badge-blue">{pol.priority}</span>
                    </div>
                    <div className="kpi-sub" style={{ marginTop: 4 }}>
                      Chain: {pol.steps.map((s) => `${s.channel.toUpperCase()} (retries: ${s.max_retries}, ack: ${s.ack_timeout_sec}s)`).join(' → ')}
                    </div>
                  </div>
                ))}
              </div>
            </section>

            <section className="card">
              <div className="section-title">Recurring Schedules</div>
              <div className="timeline-list">
                {schedules.length === 0 && (
                  <div className="kpi-sub">No recurring schedules created yet.</div>
                )}
                {schedules.map((sch) => (
                  <div key={sch.id} className="timeline-item">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <div>
                        <strong>{sch.name}</strong>
                        <div className="kpi-sub mono">
                          cron: {sch.cron_expression} · next: {new Date(sch.next_run_at).toLocaleString()}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        <span className={statusBadgeClass(sch.status)}>{sch.status}</span>
                        {sch.status === 'ACTIVE' ? (
                          <button
                            className="btn btn-sm btn-ghost"
                            onClick={() => void pinguApi.pauseSchedule(sch.id).then(() => refreshAll())}
                          >
                            Pause
                          </button>
                        ) : (
                          <button
                            className="btn btn-sm"
                            onClick={() => void pinguApi.resumeSchedule(sch.id).then(() => refreshAll())}
                          >
                            Resume
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}

      {tab === 'logs' && (
        <section className="card">
          <div className="section-title">
            <span>Immutable Delivery Audit Logs</span>
            <select
              style={{ width: 180 }}
              value={logChannelFilter}
              onChange={(e) => setLogChannelFilter(e.target.value)}
            >
              <option value="">All Channels</option>
              <option value="whatsapp">WhatsApp</option>
              <option value="sms">SMS</option>
              <option value="email">Email</option>
            </select>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Job ID</th>
                  <th>Event</th>
                  <th>Channel</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {logs.map((lg) => (
                  <tr key={lg.id}>
                    <td>{new Date(lg.occurred_at).toLocaleTimeString()}</td>
                    <td className="mono">{lg.job_id}</td>
                    <td>
                      <span className={statusBadgeClass(lg.event_type)}>{lg.event_type}</span>
                    </td>
                    <td>{lg.channel ? lg.channel.toUpperCase() : '—'}</td>
                    <td className="mono kpi-sub">{JSON.stringify(lg.details)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
