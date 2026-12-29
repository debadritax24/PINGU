import { useEffect, useState } from 'react';
import {
  pinguApi,
  type AnalyticsSummary,
  type DeliveryLog,
  type FallbackPolicy,
  type NotificationJob,
  type ProviderHealth,
} from '../api.ts';
import {
  CircularProgressRing,
  DonutChart,
  EmptyState,
  SimpleBarChart,
  StatusBadge,
} from '../components/UiPrimitives.tsx';

function MiniMonthCalendar({ jobs }: { jobs: NotificationJob[] }) {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const today = now.getDate();
  const firstWeekday = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const activeDays = new Set<number>();
  for (const j of jobs) {
    const d = new Date(j.scheduled_at);
    if (d.getFullYear() === year && d.getMonth() === month) {
      activeDays.add(d.getDate());
    }
  }

  const monthLabel = now.toLocaleString('en-US', { month: 'long', year: 'numeric' });
  const cells: Array<number | null> = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  return (
    <div>
      <div className="section-header" style={{ marginBottom: 8 }}>
        <span style={{ fontWeight: 600, fontSize: '0.86rem' }}>{monthLabel}</span>
        <span className="kpi-sub">Active days</span>
      </div>
      <div className="mini-calendar-grid">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((wd) => (
          <div key={wd} className="cal-head">
            {wd}
          </div>
        ))}
        {cells.map((day, idx) =>
          day === null ? (
            <div key={`e-${idx}`} />
          ) : (
            <div
              key={day}
              className={`cal-day ${day === today ? 'today' : ''} ${
                activeDays.has(day) ? 'has-activity' : ''
              }`}
            >
              {day}
            </div>
          )
        )}
      </div>
    </div>
  );
}

export function DashboardOverview({
  analytics,
  providers,
  policies,
  jobs,
  logs,
  onSelectJob,
  onNavigate,
  onRefresh,
  notify,
}: {
  analytics: AnalyticsSummary | null;
  providers: ProviderHealth[];
  policies: FallbackPolicy[];
  jobs: NotificationJob[];
  logs: DeliveryLog[];
  onSelectJob: (id: string) => void;
  onNavigate: (page: 'notifications' | 'scheduling' | 'simulator' | 'providers' | 'policies' | 'logs') => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [quickRecipient, setQuickRecipient] = useState('alex@example.com');
  const [quickPhone, setQuickPhone] = useState('+919876543210');
  const [quickPolicyId, setQuickPolicyId] = useState(policies[0]?.id ?? 'pol_payment_alert');
  const [quickMsg, setQuickMsg] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (policies.length > 0 && !policies.some((p) => p.id === quickPolicyId)) {
      setQuickPolicyId(policies[0].id);
    }
  }, [policies, quickPolicyId]);

  const hour = new Date().getHours();
  const greeting =
    hour < 12 ? 'Good morning, operator.' : hour < 17 ? 'Good afternoon, operator.' : 'Good evening, operator.';

  const pendingCount =
    (analytics?.by_status['SCHEDULED'] ?? 0) +
    (analytics?.by_status['QUEUED'] ?? 0) +
    (analytics?.by_status['DISPATCHING'] ?? 0) +
    (analytics?.by_status['RETRY_WAIT'] ?? 0) +
    (analytics?.by_status['AWAITING_ACK'] ?? 0);

  const healthyProviders = providers.filter((p) => p.circuit_state === 'CLOSED').length;
  const providerHealthPct =
    providers.length > 0 ? Math.round((healthyProviders / providers.length) * 100) : 100;

  const activePolicy = policies.find((p) => p.id === quickPolicyId) ?? policies[0];
  const recentFallbacks = logs.filter((l) => l.event_type === 'FALLBACK_TRIGGERED').slice(0, 4);

  const channelSegments = [
    { label: 'WhatsApp', value: analytics?.channel_stats.whatsapp.delivered ?? 0, color: '#5d7f71' },
    { label: 'SMS', value: analytics?.channel_stats.sms.delivered ?? 0, color: '#e07a5f' },
    { label: 'Email', value: analytics?.channel_stats.email.delivered ?? 0, color: '#8da89d' },
  ];

  const volumeChartData = (analytics?.daily_volume ?? []).map((d) => ({
    label: d.day.slice(5),
    value: d.total,
    color: 'var(--accent)',
  }));

  const handleQuickSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickMsg.trim()) return;
    setSending(true);
    try {
      const res = await pinguApi.scheduleNotification({
        policy_id: activePolicy?.id ?? 'pol_payment_alert',
        recipient: {
          email: quickRecipient.trim() || undefined,
          phone_sms: quickPhone.trim() || undefined,
          phone_whatsapp: quickPhone.trim() || undefined,
        },
        message_override: {
          email: { subject: 'PINGU Notification', body: quickMsg.trim() },
          sms: { body: quickMsg.trim() },
          whatsapp: { body: quickMsg.trim() },
        },
      });
      setQuickMsg('');
      notify('success', `Dispatched ${res.notification_id}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* Scenic Storybook Banner Header (Quiet Place style) */}
      <section className="scenic-banner">
        <img
          src="/pingu-banner.jpg"
          alt="PINGU pine shoreline illustration"
          className="scenic-banner-img"
        />
        <div className="scenic-banner-overlay">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <span className="live-dot" />
            <span className="kpi-label">
              Providers {healthyProviders}/{providers.length} Healthy
            </span>
          </div>
          <h2 className="greeting-title" style={{ fontSize: '1.3rem' }}>
            {greeting}
          </h2>
          <p className="greeting-sub" style={{ marginBottom: 12 }}>
            {analytics?.delivered_count ?? 0} delivered ·{' '}
            {analytics?.fallback_rescued_count ?? 0} rescued via fallback · {pendingCount} pending.
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm btn-coral" onClick={() => onNavigate('notifications')}>
              + Schedule Notification
            </button>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('simulator')}>
              Open Simulator
            </button>
          </div>
        </div>
      </section>

      {/* Compact Ring KPIs (TeamHub style) */}
      <section className="kpi-grid" style={{ marginBottom: 0 }}>
        <div className="card ring-kpi-card">
          <div>
            <div className="kpi-label">Total Notifications</div>
            <div className="kpi-value">{analytics?.total_jobs ?? 0}</div>
            <div className="kpi-sub">
              Delivered: {analytics?.delivered_count ?? 0} · Failed: {analytics?.failed_count ?? 0}
            </div>
          </div>
          <CircularProgressRing
            percent={analytics?.delivery_success_rate_pct ?? 100}
            color="var(--accent)"
          />
        </div>

        <div className="card ring-kpi-card">
          <div>
            <div className="kpi-label">Fallback Recovery</div>
            <div className="kpi-value">{analytics?.fallback_rescued_count ?? 0}</div>
            <div className="kpi-sub">Saved via alternate channel</div>
          </div>
          <CircularProgressRing
            percent={analytics?.fallback_recovery_rate_pct ?? 0}
            color="var(--coral)"
          />
        </div>

        <div className="card ring-kpi-card">
          <div>
            <div className="kpi-label">Provider Health</div>
            <div className="kpi-value">
              {healthyProviders}/{providers.length}
            </div>
            <div className="kpi-sub">Circuits CLOSED</div>
          </div>
          <CircularProgressRing percent={providerHealthPct} color="var(--green)" />
        </div>

        <div className="card ring-kpi-card">
          <div>
            <div className="kpi-label">Avg Latency</div>
            <div className="kpi-value">{analytics?.avg_delivery_ms ?? 0} ms</div>
            <div className="kpi-sub">Retries: {analytics?.retry_attempts ?? 0}</div>
          </div>
          <CircularProgressRing
            percent={Math.min(100, Math.round(((analytics?.avg_delivery_ms ?? 0) / 1000) * 100))}
            label={`${analytics?.avg_delivery_ms ?? 0}ms`}
            color="var(--yellow)"
          />
        </div>
      </section>

      {/* 4-Card Quiet Place Bento Grid */}
      <div className="bento-grid">
        {/* Card 1: Delivery Stats & Calendar */}
        <section className="card">
          <div className="section-header">
            <h3>Delivery Stats</h3>
            <span className="kpi-sub">{analytics?.total_attempts ?? 0} attempts</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <MiniMonthCalendar jobs={jobs} />
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 12 }}>
              <SimpleBarChart data={volumeChartData} height={110} />
            </div>
          </div>
        </section>

        {/* Card 2: Quick Dispatch ("Quick Input" card) */}
        <section className="card">
          <div className="section-header">
            <h3>Quick Dispatch</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('notifications')}>
              Full Composer
            </button>
          </div>
          <form onSubmit={handleQuickSend}>
            <div className="form-group">
              <label htmlFor="quick-msg">Message</label>
              <textarea
                id="quick-msg"
                rows={4}
                placeholder="Write a notification to send immediately..."
                value={quickMsg}
                onChange={(e) => setQuickMsg(e.target.value)}
                required
              />
            </div>
            <div className="row-2">
              <div className="form-group">
                <label htmlFor="quick-email">Email</label>
                <input
                  id="quick-email"
                  value={quickRecipient}
                  onChange={(e) => setQuickRecipient(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label htmlFor="quick-phone">Phone (SMS / WA)</label>
                <input
                  id="quick-phone"
                  value={quickPhone}
                  onChange={(e) => setQuickPhone(e.target.value)}
                />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end' }}>
              <div style={{ flex: 1 }}>
                <label htmlFor="quick-policy">Fallback Policy</label>
                <select
                  id="quick-policy"
                  value={quickPolicyId}
                  onChange={(e) => setQuickPolicyId(e.target.value)}
                >
                  {policies.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
              <button className="btn btn-coral" type="submit" disabled={sending}>
                {sending ? 'Sending...' : 'Send'}
              </button>
            </div>
          </form>
        </section>

        {/* Card 3: Active Fallback Preview & Channel Distribution */}
        <section className="card">
          <div className="section-header">
            <h3>Channel &amp; Policy Preview</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('policies')}>
              Policies
            </button>
          </div>
          {activePolicy && (
            <div className="flow-strip" style={{ marginBottom: 14 }}>
              {activePolicy.steps.map((s, idx) => (
                <span key={s.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span className="flow-node">{s.channel.toUpperCase()}</span>
                  {idx < activePolicy.steps.length - 1 && <span style={{ color: 'var(--muted)' }}>→</span>}
                </span>
              ))}
            </div>
          )}
          <DonutChart
            segments={channelSegments}
            centerValue={analytics?.delivered_count ?? 0}
            centerLabel="Delivered"
          />
          {recentFallbacks.length > 0 && (
            <div style={{ marginTop: 14, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
              <div className="kpi-label" style={{ marginBottom: 6 }}>
                Recent Fallbacks
              </div>
              <div className="timeline-list">
                {recentFallbacks.map((ev) => (
                  <button
                    key={ev.id}
                    type="button"
                    className="table-link-btn kpi-sub mono"
                    onClick={() => onSelectJob(ev.job_id)}
                  >
                    {ev.job_id}: {String(ev.details['from_channel'] ?? '').toUpperCase()} →{' '}
                    {String(ev.details['to_channel'] ?? '').toUpperCase()}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Card 4: Notification Queue / Checklist ("Todo List" style) */}
        <section className="card">
          <div className="section-header">
            <h3>Recent Activity Queue</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('notifications')}>
              View All
            </button>
          </div>
          {jobs.length === 0 ? (
            <EmptyState message="No notifications dispatched yet." />
          ) : (
            <div className="timeline-list">
              {jobs.slice(0, 6).map((j) => (
                <button
                  key={j.id}
                  type="button"
                  className="timeline-item row-action-btn"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 10,
                  }}
                  onClick={() => onSelectJob(j.id)}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                      {j.recipient.email ?? j.recipient.phone_sms ?? j.id}
                    </div>
                    <div className="kpi-sub mono">
                      {j.id} · {j.delivered_channel ? j.delivered_channel.toUpperCase() : 'pending'}
                    </div>
                  </div>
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
