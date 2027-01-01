import { useState } from 'react';
import { pinguApi, type ProviderHealth, type SimulationMode } from '../api.ts';
import { StatusBadge } from '../components/UiPrimitives.tsx';

interface CredentialFieldDef {
  key: string;
  label: string;
  secret?: boolean;
  placeholder: string;
}

const PROVIDER_LABELS: Record<
  string,
  { title: string; envVars: string[]; fields: CredentialFieldDef[] }
> = {
  email: {
    title: 'Resend Email',
    envVars: ['PINGU_EMAIL_MODE', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'RESEND_WEBHOOK_SECRET'],
    fields: [
      { key: 'api_key', label: 'Resend API Key', secret: true, placeholder: 're_...' },
      { key: 'from_email', label: 'Sender Email', placeholder: 'alerts@yourdomain.com' },
    ],
  },
  sms: {
    title: 'Twilio SMS',
    envVars: ['PINGU_SMS_MODE', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
    fields: [
      { key: 'account_sid', label: 'Twilio Account SID', placeholder: 'AC...' },
      { key: 'auth_token', label: 'Twilio Auth Token', secret: true, placeholder: '••••••••' },
      { key: 'from_number', label: 'Twilio From Number', placeholder: '+15551234567' },
    ],
  },
  whatsapp: {
    title: 'WhatsApp (Meta Cloud API / Twilio)',
    envVars: [
      'PINGU_WHATSAPP_MODE',
      'PINGU_WHATSAPP_PROVIDER',
      'META_WA_ACCESS_TOKEN',
      'META_WA_PHONE_NUMBER_ID',
      'TWILIO_WHATSAPP_FROM',
    ],
    fields: [
      { key: 'access_token', label: 'Meta Access Token (meta)', secret: true, placeholder: 'EAAG...' },
      { key: 'phone_number_id', label: 'Meta Phone Number ID (meta)', placeholder: '104958...' },
      { key: 'account_sid', label: 'Twilio Account SID (twilio)', placeholder: 'AC...' },
      { key: 'auth_token', label: 'Twilio Auth Token (twilio)', secret: true, placeholder: '••••••••' },
      { key: 'from_number', label: 'Twilio WhatsApp From (twilio)', placeholder: 'whatsapp:+14155238886' },
    ],
  },
};

export function ProvidersPage({
  providers,
  onRefresh,
  notify,
}: {
  providers: ProviderHealth[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [openEditorId, setOpenEditorId] = useState<string | null>(null);
  const [credInputs, setCredInputs] = useState<Record<string, Record<string, string>>>({});
  const [savingId, setSavingId] = useState<string | null>(null);

  const handleSimChange = async (providerId: string, mode: SimulationMode) => {
    try {
      await pinguApi.setProviderSimulation(providerId, mode);
      notify('info', `Updated simulation mode for ${providerId} to ${mode}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleFieldChange = (providerId: string, fieldKey: string, val: string) => {
    setCredInputs((prev) => ({
      ...prev,
      [providerId]: {
        ...(prev[providerId] ?? {}),
        [fieldKey]: val,
      },
    }));
  };

  const handleSaveCredentials = async (providerId: string) => {
    const raw = credInputs[providerId] ?? {};
    const payload: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (v.trim()) payload[k] = v.trim();
    }
    if (Object.keys(payload).length === 0) {
      notify('error', 'Enter at least one credential value to save.');
      return;
    }
    setSavingId(providerId);
    try {
      await pinguApi.setProviderCredentials(providerId, payload);
      setCredInputs((prev) => ({ ...prev, [providerId]: {} }));
      setOpenEditorId(null);
      notify('success', 'Encrypted tenant credentials saved (AES-256-GCM).');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingId(null);
    }
  };

  const handleClearCredentials = async (providerId: string) => {
    setSavingId(providerId);
    try {
      await pinguApi.clearProviderCredentials(providerId);
      notify('info', 'Cleared saved tenant credentials.');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setSavingId(null);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="card">
        <div className="section-header">
          <h3>Provider Integrations &amp; Circuit Breakers</h3>
          <span className="kpi-sub">
            Tenant credentials are encrypted with AES-256-GCM on write and never returned to the browser.
          </span>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
            gap: 16,
          }}
        >
          {providers.map((p) => {
            const meta = PROVIDER_LABELS[p.channel];
            const isEditorOpen = openEditorId === p.provider_config_id;
            const fields = meta?.fields ?? [];
            const formValues = credInputs[p.provider_config_id] ?? {};
            return (
              <div key={p.provider_config_id} className="timeline-item" style={{ padding: 16 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: 8,
                  }}
                >
                  <div>
                    <strong style={{ fontSize: '1rem' }}>{meta?.title ?? p.provider_name}</strong>
                    <div className="kpi-sub mono">
                      {p.channel.toUpperCase()} · {p.provider_name}
                    </div>
                  </div>
                  <StatusBadge status={p.circuit_state} />
                </div>

                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  <StatusBadge status={p.provider_mode} />
                  <span className={`badge ${p.configured ? 'badge-green' : 'badge-yellow'}`}>
                    {p.configured ? 'CONFIGURED' : 'NOT CONFIGURED FOR REAL'}
                  </span>
                  {p.has_tenant_credentials && (
                    <span className="badge badge-blue">TENANT VAULT</span>
                  )}
                </div>

                <div className="kpi-sub" style={{ marginTop: 12 }}>
                  <div>Consecutive failures: {p.consecutive_failures}</div>
                  <div>Recent error rate: {Math.round(p.recent_error_rate * 100)}% ({p.recent_sample_count} samples)</div>
                  <div>
                    Last success:{' '}
                    {p.last_success_at ? new Date(p.last_success_at).toLocaleString() : '—'}
                  </div>
                  <div>
                    Last error: {p.last_error_at ? new Date(p.last_error_at).toLocaleString() : '—'}
                  </div>
                </div>

                <div className="form-group" style={{ marginTop: 12 }}>
                  <label htmlFor={`prov-sim-${p.provider_config_id}`}>
                    Fault-Injection Simulation Mode (MOCK testing)
                  </label>
                  <select
                    id={`prov-sim-${p.provider_config_id}`}
                    value={p.simulation_mode}
                    onChange={(e) =>
                      void handleSimChange(p.provider_config_id, e.target.value as SimulationMode)
                    }
                  >
                    <option value="NORMAL">NORMAL (Healthy)</option>
                    <option value="TRANSIENT_ERROR">TRANSIENT_ERROR (Retry)</option>
                    <option value="PROVIDER_OUTAGE">PROVIDER_OUTAGE (Circuit OPEN)</option>
                    <option value="PERMANENT_ERROR">PERMANENT_ERROR (Instant Fallback)</option>
                    <option value="ASYNC_TIMEOUT">ASYNC_TIMEOUT (Await Webhook)</option>
                    <option value="UNCERTAIN_TIMEOUT">UNCERTAIN_TIMEOUT (Reconciliation)</option>
                  </select>
                </div>

                <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() =>
                      setOpenEditorId(isEditorOpen ? null : p.provider_config_id)
                    }
                  >
                    {isEditorOpen ? 'Hide Credential Form' : 'Configure Encrypted Credentials (Admin)'}
                  </button>
                  {p.has_tenant_credentials && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={savingId === p.provider_config_id}
                      onClick={() => void handleClearCredentials(p.provider_config_id)}
                    >
                      Clear Saved Credentials
                    </button>
                  )}
                </div>

                {isEditorOpen && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: 12,
                      borderRadius: 8,
                      border: '1px solid var(--border)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 10,
                    }}
                  >
                    <div className="kpi-sub">
                      Write-only form. Submitted values are encrypted at rest and never read back.
                    </div>
                    {fields.map((f) => (
                      <div key={f.key} className="form-group" style={{ marginBottom: 0 }}>
                        <label htmlFor={`prov-cred-${p.provider_config_id}-${f.key}`}>
                          {f.label}
                        </label>
                        <input
                          id={`prov-cred-${p.provider_config_id}-${f.key}`}
                          type={f.secret ? 'password' : 'text'}
                          placeholder={f.placeholder}
                          value={formValues[f.key] ?? ''}
                          onChange={(e) =>
                            handleFieldChange(p.provider_config_id, f.key, e.target.value)
                          }
                        />
                      </div>
                    ))}
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={savingId === p.provider_config_id}
                        onClick={() => void handleSaveCredentials(p.provider_config_id)}
                      >
                        {savingId === p.provider_config_id ? 'Saving...' : 'Save Encrypted Credentials'}
                      </button>
                    </div>
                  </div>
                )}

                {meta && (
                  <div className="kpi-sub mono" style={{ marginTop: 8 }}>
                    Env vars: {meta.envVars.join(', ')}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
