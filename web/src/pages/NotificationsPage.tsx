import { useEffect, useMemo, useState } from 'react';
import {
  pinguApi,
  type Channel,
  type FallbackPolicy,
  type NotificationJob,
  type NotificationTemplate,
} from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export function NotificationsPage({
  jobs,
  policies,
  templates,
  defaultTimezone,
  onSelectJob,
  onRefresh,
  notify,
}: {
  jobs: NotificationJob[];
  policies: FallbackPolicy[];
  templates: NotificationTemplate[];
  defaultTimezone: string;
  onSelectJob: (id: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [showCreate, setShowCreate] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [channelFilter, setChannelFilter] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 10;

  // Create form state
  const [policyId, setPolicyId] = useState(policies[0]?.id ?? 'pol_payment_alert');
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? '');
  const [email, setEmail] = useState('alex@example.com');
  const [phoneSms, setPhoneSms] = useState('+919876543210');
  const [phoneWa, setPhoneWa] = useState('+919876543210');
  const [timezone, setTimezone] = useState(defaultTimezone || 'UTC');
  const [optOuts, setOptOuts] = useState<Channel[]>([]);
  const [scheduledLocal, setScheduledLocal] = useState('');
  const [customSubject, setCustomSubject] = useState('');
  const [customBody, setCustomBody] = useState('');
  const [varName, setVarName] = useState('Alex');
  const [varAmount, setVarAmount] = useState('INR 2,499');
  const [varRef, setVarRef] = useState('INV-2026-441');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (policies.length > 0 && !policies.some((p) => p.id === policyId)) {
      setPolicyId(policies[0].id);
    }
  }, [policies, policyId]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return jobs.filter((j) => {
      if (statusFilter && j.status !== statusFilter) return false;
      if (channelFilter && j.delivered_channel !== channelFilter) return false;
      if (dateFilter) {
        const localDay = new Date(j.created_at).toLocaleDateString('en-CA');
        if (localDay !== dateFilter) return false;
      }
      if (q) {
        const hay = `${j.id} ${j.recipient.email ?? ''} ${j.recipient.phone_sms ?? ''} ${j.recipient.phone_whatsapp ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [jobs, search, statusFilter, channelFilter, dateFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = filtered.slice((safePage - 1) * pageSize, safePage * pageSize);

  const selectedTemplate = templates.find((t) => t.id === templateId);

  const handleToggleOptOut = (ch: Channel) => {
    setOptOuts((prev) => (prev.includes(ch) ? prev.filter((c) => c !== ch) : [...prev, ch]));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      const scheduledAt = scheduledLocal ? new Date(scheduledLocal).toISOString() : null;
      const trimmedSubject = customSubject.trim();
      const trimmedBody = customBody.trim();
      const selectedTplEmailBody = selectedTemplate?.channel_variants.email?.body ?? '';

      const messageOverride = trimmedBody
        ? {
            email: { subject: trimmedSubject || 'PINGU Notification', body: trimmedBody },
            sms: { body: trimmedBody },
            whatsapp: { body: trimmedBody },
          }
        : trimmedSubject
          ? {
              email: {
                subject: trimmedSubject,
                body: selectedTplEmailBody || trimmedSubject,
              },
            }
          : undefined;

      const res = await pinguApi.scheduleNotification({
        policy_id: policyId || policies[0]?.id,
        template_id: trimmedBody ? null : templateId || null,
        scheduled_at: scheduledAt,
        recipient: {
          email: email.trim() || undefined,
          phone_sms: phoneSms.trim() || undefined,
          phone_whatsapp: phoneWa.trim() || undefined,
          timezone: timezone.trim() || 'UTC',
          opt_outs: optOuts,
        },
        variables: {
          ...(varName.trim() ? { customer_name: varName.trim() } : {}),
          ...(varAmount.trim() ? { amount: varAmount.trim() } : {}),
          ...(varRef.trim() ? { reference: varRef.trim() } : {}),
          ...(trimmedBody ? { details: trimmedBody } : {}),
        },
        message_override: messageOverride,
      });
      notify('success', `Notification ${res.notification_id} (${res.status}) created.`);
      setShowCreate(false);
      await onRefresh();
      onSelectJob(res.notification_id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="card">
        <div className="section-header">
          <h3>Notifications</h3>
          <button className="btn" onClick={() => setShowCreate((v) => !v)}>
            {showCreate ? 'Close Composer' : '+ Create Notification'}
          </button>
        </div>

        {showCreate && (
          <form
            onSubmit={handleCreate}
            style={{
              background: 'var(--panel-2)',
              border: '1px solid var(--border)',
              borderRadius: 10,
              padding: 16,
              marginBottom: 18,
            }}
          >
            <div className="grid-2">
              <div>
                <div className="form-group">
                  <label htmlFor="notif-policy">Fallback Policy</label>
                  <select id="notif-policy" value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
                    {policies.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.steps.map((s) => s.channel).join(' → ')})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label htmlFor="notif-template">Template (or leave blank to use custom message)</label>
                  <select id="notif-template" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                    <option value="">Custom Message</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="row-2">
                  <div className="form-group">
                    <label htmlFor="notif-email">Email</label>
                    <input id="notif-email" value={email} onChange={(e) => setEmail(e.target.value)} />
                  </div>
                  <div className="form-group">
                    <label htmlFor="notif-sms">SMS Phone</label>
                    <input id="notif-sms" value={phoneSms} onChange={(e) => setPhoneSms(e.target.value)} />
                  </div>
                </div>

                <div className="row-2">
                  <div className="form-group">
                    <label htmlFor="notif-wa">WhatsApp Phone</label>
                    <input id="notif-wa" value={phoneWa} onChange={(e) => setPhoneWa(e.target.value)} />
                  </div>
                  <div className="form-group">
                    <label htmlFor="notif-tz">Recipient Timezone</label>
                    <input id="notif-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} />
                  </div>
                </div>

                <div className="form-group">
                  <label>Channel Opt-Outs</label>
                  <div className="checkbox-row">
                    {(['email', 'sms', 'whatsapp'] as Channel[]).map((ch) => (
                      <label key={ch} htmlFor={`notif-optout-${ch}`}>
                        <input
                          id={`notif-optout-${ch}`}
                          type="checkbox"
                          checked={optOuts.includes(ch)}
                          onChange={() => handleToggleOptOut(ch)}
                        />
                        {ch}
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div>
                <div className="row-2">
                  <div className="form-group">
                    <label htmlFor="notif-sched">Schedule Date/Time (empty = immediate)</label>
                    <input
                      id="notif-sched"
                      type="datetime-local"
                      value={scheduledLocal}
                      onChange={(e) => setScheduledLocal(e.target.value)}
                    />
                  </div>
                  <div className="form-group">
                    <label htmlFor="notif-var-name">Customer Name Variable</label>
                    <input id="notif-var-name" value={varName} onChange={(e) => setVarName(e.target.value)} />
                  </div>
                </div>

                <div className="row-2">
                  <div className="form-group">
                    <label htmlFor="notif-var-amt">Amount Variable</label>
                    <input id="notif-var-amt" value={varAmount} onChange={(e) => setVarAmount(e.target.value)} />
                  </div>
                  <div className="form-group">
                    <label htmlFor="notif-var-ref">Reference Variable</label>
                    <input id="notif-var-ref" value={varRef} onChange={(e) => setVarRef(e.target.value)} />
                  </div>
                </div>

                <div className="form-group">
                  <label htmlFor="notif-subj">Custom Subject (optional override)</label>
                  <input
                    id="notif-subj"
                    placeholder="Overrides template subject"
                    value={customSubject}
                    onChange={(e) => setCustomSubject(e.target.value)}
                  />
                </div>

                <div className="form-group">
                  <label htmlFor="notif-body">Custom Message Content (optional override)</label>
                  <textarea
                    id="notif-body"
                    rows={3}
                    placeholder="Leave empty to render selected template..."
                    value={customBody}
                    onChange={(e) => setCustomBody(e.target.value)}
                  />
                </div>

                {selectedTemplate && !customBody.trim() && (
                  <div className="timeline-item" style={{ marginBottom: 12 }}>
                    <div className="kpi-label">Template Preview</div>
                    <div className="kpi-sub" style={{ marginTop: 4 }}>
                      {selectedTemplate.channel_variants.email?.body ??
                        selectedTemplate.channel_variants.sms?.body ??
                        selectedTemplate.channel_variants.whatsapp?.body}
                    </div>
                  </div>
                )}

                <button className="btn" type="submit" disabled={submitting} style={{ width: '100%' }}>
                  {submitting
                    ? 'Submitting...'
                    : scheduledLocal
                      ? 'Schedule Notification'
                      : 'Send Notification Now'}
                </button>
              </div>
            </div>
          </form>
        )}

        {/* Filters */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
            gap: 10,
            marginBottom: 14,
          }}
        >
          <input
            aria-label="Filter notifications by ID, email, or phone"
            placeholder="Search ID, email, phone..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
          />
          <select
            aria-label="Filter by notification status"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Statuses</option>
            <option value="DELIVERED">DELIVERED</option>
            <option value="SCHEDULED">SCHEDULED</option>
            <option value="RETRY_WAIT">RETRY_WAIT</option>
            <option value="AWAITING_ACK">AWAITING_ACK</option>
            <option value="RECONCILIATION_REQUIRED">RECONCILIATION_REQUIRED</option>
            <option value="FAILED">FAILED</option>
            <option value="CANCELED">CANCELED</option>
            <option value="EXPIRED">EXPIRED</option>
          </select>
          <select
            aria-label="Filter by delivered channel"
            value={channelFilter}
            onChange={(e) => {
              setChannelFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">All Delivered Channels</option>
            <option value="whatsapp">WhatsApp</option>
            <option value="sms">SMS</option>
            <option value="email">Email</option>
          </select>
          <input
            aria-label="Filter by creation date"
            type="date"
            value={dateFilter}
            onChange={(e) => {
              setDateFilter(e.target.value);
              setPage(1);
            }}
          />
        </div>

        {paged.length === 0 ? (
          <EmptyState message="No notifications match your current filters." />
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ID</th>
                  <th>Recipient</th>
                  <th>Status</th>
                  <th>Delivered Via</th>
                  <th>Step</th>
                  <th>Scheduled</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {paged.map((j) => (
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
                    <td>{j.recipient.email ?? j.recipient.phone_sms ?? j.recipient.phone_whatsapp ?? '—'}</td>
                    <td>
                      <StatusBadge status={j.status} />
                    </td>
                    <td>{j.delivered_channel ? j.delivered_channel.toUpperCase() : '—'}</td>
                    <td>#{j.current_step_index + 1}</td>
                    <td>{new Date(j.scheduled_at).toLocaleString()}</td>
                    <td>
                      {(j.status === 'SCHEDULED' || j.status === 'QUEUED' || j.status === 'RETRY_WAIT') && (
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
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 14 }}>
          <span className="kpi-sub">
            Showing {paged.length} of {filtered.length} notifications
          </span>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn btn-sm btn-ghost"
              disabled={safePage <= 1}
              onClick={() => setPage(Math.max(1, safePage - 1))}
            >
              Previous
            </button>
            <span className="kpi-sub" style={{ alignSelf: 'center' }}>
              Page {safePage} / {totalPages}
            </span>
            <button
              className="btn btn-sm btn-ghost"
              disabled={safePage >= totalPages}
              onClick={() => setPage(Math.min(totalPages, safePage + 1))}
            >
              Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
