import { useMemo, useState } from 'react';
import type { DeliveryLog } from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export function LogsPage({
  logs,
  onSelectJob,
}: {
  logs: DeliveryLog[];
  onSelectJob: (id: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [eventFilter, setEventFilter] = useState('');

  const eventTypes = useMemo(
    () => Array.from(new Set(logs.map((l) => l.event_type))).sort(),
    [logs]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return logs.filter((l) => {
      if (channelFilter && l.channel !== channelFilter) return false;
      if (eventFilter && l.event_type !== eventFilter) return false;
      if (q) {
        const hay = `${l.job_id} ${l.event_type} ${JSON.stringify(l.details)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [logs, search, channelFilter, eventFilter]);

  return (
    <section className="card">
      <div className="section-header">
        <h3>System Activity &amp; Immutable Audit Logs ({filtered.length})</h3>
      </div>

      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
          gap: 10,
          marginBottom: 14,
        }}
      >
        <input
          aria-label="Search job ID or details"
          placeholder="Search job ID or details..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select
          aria-label="Filter logs by channel"
          value={channelFilter}
          onChange={(e) => setChannelFilter(e.target.value)}
        >
          <option value="">All Channels</option>
          <option value="whatsapp">WhatsApp</option>
          <option value="sms">SMS</option>
          <option value="email">Email</option>
        </select>
        <select
          aria-label="Filter logs by event type"
          value={eventFilter}
          onChange={(e) => setEventFilter(e.target.value)}
        >
          <option value="">All Event Types</option>
          {eventTypes.map((ev) => (
            <option key={ev} value={ev}>
              {ev}
            </option>
          ))}
        </select>
      </div>

      {filtered.length === 0 ? (
        <EmptyState message="No audit log entries match your filters." />
      ) : (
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
              {filtered.map((lg) => (
                <tr key={lg.id} className="clickable">
                  <td>{new Date(lg.occurred_at).toLocaleString()}</td>
                  <td className="mono">
                    <button
                      type="button"
                      className="table-link-btn mono"
                      onClick={() => onSelectJob(lg.job_id)}
                    >
                      {lg.job_id}
                    </button>
                  </td>
                  <td>
                    <StatusBadge status={lg.event_type} />
                  </td>
                  <td>{lg.channel ? lg.channel.toUpperCase() : '—'}</td>
                  <td className="mono kpi-sub" style={{ maxWidth: 420, wordBreak: 'break-word' }}>
                    {JSON.stringify(lg.details)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
