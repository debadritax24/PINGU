import { useEffect, useState } from 'react';
import {
  getApiKey,
  pinguApi,
  setApiKey,
  type ApiKeyRecord,
  type ApiKeyRole,
  type OutboundWebhookDelivery,
  type TenantInfo,
} from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export function SettingsPage({
  tenant,
  apiKeys,
  webhookDeliveries = [],
  onSignOut,
  theme,
  onToggleTheme,
  defaultTimezone,
  onChangeTimezone,
  onRefresh,
  notify,
}: {
  tenant: TenantInfo | null;
  apiKeys: ApiKeyRecord[];
  webhookDeliveries?: OutboundWebhookDelivery[];
  onSignOut?: () => void;
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  defaultTimezone: string;
  onChangeTimezone: (tz: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [activeClientKey, setActiveClientKey] = useState(getApiKey());
  const [webhookUrl, setWebhookUrl] = useState(tenant?.webhook_url ?? '');
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<string | null>(null);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyRole, setNewKeyRole] = useState<ApiKeyRole>('DEVELOPER');
  const [revealedKey, setRevealedKey] = useState<string | null>(null);

  useEffect(() => {
    setWebhookUrl(tenant?.webhook_url ?? '');
  }, [tenant?.webhook_url]);

  const handleSaveClientKey = (e: React.FormEvent) => {
    e.preventDefault();
    setApiKey(activeClientKey);
    notify('success', 'Updated browser API key.');
    void onRefresh();
  };

  const handleSaveWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await pinguApi.updateTenantWebhook(webhookUrl.trim() || null);
      notify('success', 'Updated tenant outbound webhook URL.');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRotateWebhookSecret = async () => {
    try {
      const res = await pinguApi.rotateTenantWebhookSecret();
      setRevealedWebhookSecret(res.webhook_secret);
      notify('info', 'Rotated outbound webhook signing secret. Copy it now.');
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleCreateKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyName.trim()) return;
    try {
      const res = await pinguApi.createApiKey({ name: newKeyName.trim(), role: newKeyRole });
      setRevealedKey(res.api_key);
      setNewKeyName('');
      notify('success', `Created API key "${res.record.name}".`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRotate = async (id: string) => {
    try {
      const res = await pinguApi.rotateApiKey(id);
      setRevealedKey(res.api_key);
      notify('info', 'Rotated API key. Copy the new secret now.');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleRevoke = async (id: string) => {
    try {
      await pinguApi.revokeApiKey(id);
      notify('info', 'Revoked API key.');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="grid-2">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
        <section className="card">
          <div className="section-header">
            <h3>Workspace &amp; Preferences</h3>
          </div>
          <div className="kpi-sub" style={{ marginBottom: 12 }}>
            Tenant: <strong>{tenant?.name ?? '—'}</strong> (<span className="mono">{tenant?.id ?? '—'}</span>)
          </div>

          <div className="row-2">
            <div className="form-group">
              <label htmlFor="settings-theme">Theme</label>
              <button
                id="settings-theme"
                type="button"
                className="btn btn-ghost"
                style={{ width: '100%' }}
                onClick={onToggleTheme}
              >
                Switch to {theme === 'dark' ? 'Light' : 'Dark'} Theme
              </button>
            </div>
            <div className="form-group">
              <label htmlFor="settings-tz">Default Timezone</label>
              <input
                id="settings-tz"
                value={defaultTimezone}
                onChange={(e) => onChangeTimezone(e.target.value)}
                placeholder="UTC or Asia/Kolkata"
              />
            </div>
          </div>

          <form onSubmit={handleSaveWebhook}>
            <div className="form-group">
              <label htmlFor="settings-webhook-url">Outbound Status Webhook URL</label>
              <input
                id="settings-webhook-url"
                placeholder="https://your-app.example/webhooks/pingu"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button className="btn btn-sm" type="submit">
                Save Webhook URL
              </button>
              <button
                className="btn btn-sm btn-ghost"
                type="button"
                onClick={() => void handleRotateWebhookSecret()}
              >
                Rotate Signing Secret
              </button>
            </div>
          </form>

          {revealedWebhookSecret && (
            <div
              className="timeline-item"
              style={{
                marginTop: 12,
                borderColor: 'var(--green)',
                background: 'rgba(34, 197, 94, 0.08)',
              }}
            >
              <div className="kpi-label" style={{ color: 'var(--green)' }}>
                New Webhook Signing Secret (Shown Once — Copy Now)
              </div>
              <div className="mono" style={{ marginTop: 6, wordBreak: 'break-all' }}>
                {revealedWebhookSecret}
              </div>
              <button
                className="btn btn-sm btn-ghost"
                type="button"
                style={{ marginTop: 8 }}
                onClick={() => setRevealedWebhookSecret(null)}
              >
                Dismiss
              </button>
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Outbound Webhook Deliveries ({webhookDeliveries.length})</h3>
          </div>
          {webhookDeliveries.length === 0 ? (
            <EmptyState message="No outbound webhook deliveries recorded yet." />
          ) : (
            <div className="timeline-list">
              {webhookDeliveries.slice(0, 8).map((d) => (
                <div key={d.id} className="timeline-item">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong className="mono">{d.event_type}</strong>
                    <StatusBadge status={d.status} />
                  </div>
                  <div className="kpi-sub mono" style={{ marginTop: 4 }}>
                    HTTP {d.http_status ?? '—'} · attempts: {d.attempt_count} ·{' '}
                    {new Date(d.created_at).toLocaleString()}
                  </div>
                  {d.error_message && (
                    <div style={{ color: 'var(--red)', fontSize: '0.8rem', marginTop: 4 }}>
                      {d.error_message}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h3>Browser Session API Key</h3>
          </div>
          <form onSubmit={handleSaveClientKey}>
            <div className="form-group">
              <label htmlFor="settings-client-key">Active Bearer Token (stored in localStorage)</label>
              <input
                id="settings-client-key"
                type="password"
                value={activeClientKey}
                onChange={(e) => setActiveClientKey(e.target.value)}
              />
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-sm" type="submit">
                Apply Token
              </button>
              {onSignOut && (
                <button className="btn btn-sm btn-ghost" type="button" onClick={onSignOut}>
                  Sign Out
                </button>
              )}
            </div>
          </form>
        </section>
      </div>

      <section className="card">
        <div className="section-header">
          <h3>API Keys ({apiKeys.length})</h3>
        </div>

        {revealedKey && (
          <div
            className="timeline-item"
            style={{
              marginBottom: 14,
              borderColor: 'var(--green)',
              background: 'rgba(34, 197, 94, 0.08)',
            }}
          >
            <div className="kpi-label" style={{ color: 'var(--green)' }}>
              New API Key (Shown Once — Copy Now)
            </div>
            <div className="mono" style={{ marginTop: 6, wordBreak: 'break-all' }}>
              {revealedKey}
            </div>
            <button
              className="btn btn-sm btn-ghost"
              style={{ marginTop: 8 }}
              onClick={() => setRevealedKey(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        <form onSubmit={handleCreateKey} style={{ marginBottom: 16 }}>
          <div className="row-2">
            <div className="form-group">
              <label htmlFor="settings-new-key-name">Key Name</label>
              <input
                id="settings-new-key-name"
                placeholder="e.g. Billing Service"
                value={newKeyName}
                onChange={(e) => setNewKeyName(e.target.value)}
                required
              />
            </div>
            <div className="form-group">
              <label htmlFor="settings-new-key-role">Role</label>
              <select
                id="settings-new-key-role"
                value={newKeyRole}
                onChange={(e) => setNewKeyRole(e.target.value as ApiKeyRole)}
              >
                <option value="ADMIN">ADMIN</option>
                <option value="DEVELOPER">DEVELOPER</option>
                <option value="VIEWER">VIEWER</option>
              </select>
            </div>
          </div>
          <button className="btn btn-sm" type="submit">
            + Generate API Key
          </button>
        </form>

        <div className="timeline-list">
          {apiKeys.map((k) => (
            <div
              key={k.id}
              className="timeline-item"
              style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
            >
              <div>
                <strong>{k.name}</strong>
                <div className="kpi-sub mono">
                  {k.key_prefix}•••••••• · {k.role} ·{' '}
                  {k.last_used_at ? `last used ${new Date(k.last_used_at).toLocaleDateString()}` : 'never used'}
                </div>
              </div>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <StatusBadge status={k.is_active ? 'ACTIVE' : 'DISABLED'} />
                {k.is_active && (
                  <>
                    <button
                      className="btn btn-sm btn-ghost"
                      onClick={() => void handleRotate(k.id)}
                    >
                      Rotate
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() => void handleRevoke(k.id)}
                    >
                      Revoke
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
