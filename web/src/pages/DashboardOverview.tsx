import type {
  AnalyticsSummary,
  DeliveryLog,
  NotificationJob,
  ProviderHealth,
} from '../api.ts';
import { EmptyState, SimpleBarChart, StatusBadge } from '../components/UiPrimitives.tsx';

export function DashboardOverview({
  analytics,
  providers,
  jobs,
  logs,
  onSelectJob,
  onNavigate,
}: {
  analytics: AnalyticsSummary | null;
  providers: ProviderHealth[];
  jobs: NotificationJob[];
  logs: DeliveryLog[];
  onSelectJob: (id: string) => void;
  onNavigate: (page: 'notifications' | 'scheduling' | 'providers' | 'logs') => void;
}) {
  const pendingCount =
    (analytics?.by_status['SCHEDULED'] ?? 0) +
    (analytics?.by_status['QUEUED'] ?? 0) +
    (analytics?.by_status['DISPATCHING'] ?? 0) +
    (analytics?.by_status['RETRY_WAIT'] ?? 0) +
    (analytics?.by_status['AWAITING_ACK'] ?? 0);

  const upcomingScheduled = jobs.filter((j) => j.status === 'SCHEDULED').slice(0, 5);
  const recentFallbacks = logs.filter((l) => l.event_type === 'FALLBACK_TRIGGERED').slice(0, 5);

  const channelChartData = [
    {
      label: 'WhatsApp',
      value: analytics?.channel_stats.whatsapp.delivered ?? 0,
      color: '#22c55e',
    },
    {
      label: 'SMS',
      value: analytics?.channel_stats.sms.delivered ?? 0,
      color: '#3b82f6',
    },
    {
      label: 'Email',
      value: analytics?.channel_stats.email.delivered ?? 0,
      color: '#a855f7',
    },
  ];

  const volumeChartData = (analytics?.daily_volume ?? []).map((d) => ({
    label: d.day.slice(5),
    value: d.total,
    color: '#3b82f6',
  }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* KPI Cards */}
      <section className="kpi-grid" style={{ marginBottom: 0 }}>
        <div className="card">
          <div className="kpi-label">Total Notifications</div>
          <div className="kpi-value">{analytics?.total_jobs ?? 0}</div>
          <div className="kpi-sub">Total attempts: {analytics?.total_attempts ?? 0}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Delivered</div>
          <div className="kpi-value" style={{ color: 'var(--green)' }}>
            {analytics?.delivered_count ?? 0}
          </div>
          <div className="kpi-sub">
            Rescued by fallback: {analytics?.fallback_rescued_count ?? 0}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Failed / Expired</div>
          <div className="kpi-value" style={{ color: 'var(--red)' }}>
            {analytics?.failed_count ?? 0}
          </div>
          <div className="kpi-sub">Retries executed: {analytics?.retry_attempts ?? 0}</div>
        </div>
        <div className="card">
          <div className="kpi-label">Pending / In-Flight</div>
          <div className="kpi-value" style={{ color: 'var(--yellow)' }}>
            {pendingCount}
          </div>
          <div className="kpi-sub">
            Scheduled: {analytics?.by_status['SCHEDULED'] ?? 0}
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Success Rate</div>
          <div className="kpi-value">{analytics?.delivery_success_rate_pct ?? 100}%</div>
          <div className="kpi-sub">
            Avg latency: {analytics?.avg_delivery_ms ?? 0} ms
          </div>
        </div>
      </section>

      {/* Charts */}
      <div className="grid-2">
        <section className="card">
          <div className="section-header">
            <h3>Delivery Volume by Day</h3>
            <span className="kpi-sub">Persisted jobs</span>
          </div>
          <SimpleBarChart data={volumeChartData} />
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Channel Deliveries</h3>
            <span className="kpi-sub">Successful deliveries per channel</span>
          </div>
          <SimpleBarChart data={channelChartData} />
        </section>
      </div>

      {/* Provider Health & Recent Fallbacks */}
      <div className="grid-2">
        <section className="card">
          <div className="section-header">
            <h3>Provider Health</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('providers')}>
              Manage
            </button>
          </div>
          <div className="timeline-list">
            {providers.map((p) => (
              <div
                key={p.provider_config_id}
                className="timeline-item"
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
              >
                <div>
                  <strong>
                    {p.channel.toUpperCase()} ({p.provider_name})
                  </strong>
                  <div className="kpi-sub">
                    Mode: {p.provider_mode} · Error rate: {Math.round(p.recent_error_rate * 100)}%
                  </div>
                </div>
                <StatusBadge status={p.circuit_state} />
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Recent Fallback Activations</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('logs')}>
              All Logs
            </button>
          </div>
          {recentFallbacks.length === 0 ? (
            <EmptyState message="No fallback activations recorded yet." />
          ) : (
            <div className="timeline-list">
              {recentFallbacks.map((ev) => (
                <div
                  key={ev.id}
                  className="timeline-item"
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectJob(ev.job_id)}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <strong>
                      {String(ev.details['from_channel'] ?? '').toUpperCase()} →{' '}
                      {String(ev.details['to_channel'] ?? '').toUpperCase()}
                    </strong>
                    <span className="kpi-sub">
                      {new Date(ev.occurred_at).toLocaleTimeString()}
                    </span>
                  </div>
                  <div className="kpi-sub mono">
                    {ev.job_id} · {String(ev.details['error_code'] ?? ev.details['reason'] ?? '')}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Recent Notifications & Upcoming Scheduled */}
      <div className="grid-2">
        <section className="card">
          <div className="section-header">
            <h3>Recent Notifications</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('notifications')}>
              View All
            </button>
          </div>
          {jobs.length === 0 ? (
            <EmptyState message="No notifications dispatched yet." />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Status</th>
                    <th>Channel</th>
                    <th>Created</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.slice(0, 6).map((j) => (
                    <tr key={j.id} className="clickable" onClick={() => onSelectJob(j.id)}>
                      <td className="mono">{j.id}</td>
                      <td>
                        <StatusBadge status={j.status} />
                      </td>
                      <td>{j.delivered_channel ? j.delivered_channel.toUpperCase() : '—'}</td>
                      <td>{new Date(j.created_at).toLocaleTimeString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Upcoming Scheduled Jobs</h3>
            <button className="btn btn-sm btn-ghost" onClick={() => onNavigate('scheduling')}>
              Scheduler
            </button>
          </div>
          {upcomingScheduled.length === 0 ? (
            <EmptyState message="No upcoming one-time scheduled jobs." />
          ) : (
            <div className="timeline-list">
              {upcomingScheduled.map((j) => (
                <div
                  key={j.id}
                  className="timeline-item"
                  style={{ cursor: 'pointer', display: 'flex', justifyContent: 'space-between' }}
                  onClick={() => onSelectJob(j.id)}
                >
                  <div>
                    <div className="mono">{j.id}</div>
                    <div className="kpi-sub">
                      Scheduled: {new Date(j.scheduled_at).toLocaleString()}
                    </div>
                  </div>
                  <StatusBadge status={j.status} />
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
