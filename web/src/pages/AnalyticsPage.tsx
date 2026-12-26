import type { AnalyticsSummary } from '../api.ts';
import { EmptyState, SimpleBarChart } from '../components/UiPrimitives.tsx';

export function AnalyticsPage({ analytics }: { analytics: AnalyticsSummary | null }) {
  if (!analytics) {
    return (
      <div className="card">
        <EmptyState message="Loading analytics..." />
      </div>
    );
  }

  const channelSuccessData = (['whatsapp', 'sms', 'email'] as const).map((ch) => ({
    label: ch.toUpperCase(),
    value: analytics.channel_stats[ch].delivered,
    color: ch === 'whatsapp' ? 'var(--accent)' : ch === 'sms' ? 'var(--coral)' : '#8da89d',
  }));

  const failureReasonData = analytics.failure_reasons.map((r) => ({
    label: r.reason,
    value: r.count,
    color: 'var(--red)',
  }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <section className="kpi-grid" style={{ marginBottom: 0 }}>
        <div className="card">
          <div className="kpi-label">Delivery Success Rate</div>
          <div className="kpi-value">{analytics.delivery_success_rate_pct}%</div>
          <div className="kpi-sub">
            {analytics.delivered_count} delivered / {analytics.failed_count} failed
          </div>
        </div>
        <div className="card">
          <div className="kpi-label">Fallback Recovery Rate</div>
          <div className="kpi-value">{analytics.fallback_recovery_rate_pct}%</div>
          <div className="kpi-sub">{analytics.fallback_rescued_count} rescued via fallback</div>
        </div>
        <div className="card">
          <div className="kpi-label">Retry Frequency</div>
          <div className="kpi-value">{analytics.retry_attempts}</div>
          <div className="kpi-sub">Out of {analytics.total_attempts} total attempts</div>
        </div>
        <div className="card">
          <div className="kpi-label">Average Delivery Latency</div>
          <div className="kpi-value">{analytics.avg_delivery_ms} ms</div>
          <div className="kpi-sub">Across recorded attempts</div>
        </div>
      </section>

      <div className="grid-2">
        <section className="card">
          <div className="section-header">
            <h3>Channel Delivery Performance</h3>
          </div>
          <SimpleBarChart data={channelSuccessData} />
          <div className="table-wrap" style={{ marginTop: 14 }}>
            <table>
              <thead>
                <tr>
                  <th>Channel</th>
                  <th>Total Attempts</th>
                  <th>Delivered</th>
                  <th>Failed / Timed Out</th>
                </tr>
              </thead>
              <tbody>
                {(['whatsapp', 'sms', 'email'] as const).map((ch) => (
                  <tr key={ch}>
                    <td>{ch.toUpperCase()}</td>
                    <td>{analytics.channel_stats[ch].total}</td>
                    <td>{analytics.channel_stats[ch].delivered}</td>
                    <td>{analytics.channel_stats[ch].failed}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Top Failure Reasons</h3>
          </div>
          <SimpleBarChart data={failureReasonData} />
        </section>
      </div>
    </div>
  );
}
