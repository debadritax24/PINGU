import { pinguApi, type ProviderHealth, type SimulationMode } from '../api.ts';
import { StatusBadge } from '../components/UiPrimitives.tsx';

const PROVIDER_LABELS: Record<string, { title: string; envVars: string[] }> = {
  email: {
    title: 'Resend Email',
    envVars: ['PINGU_EMAIL_MODE', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'RESEND_WEBHOOK_SECRET'],
  },
  sms: {
    title: 'Twilio SMS',
    envVars: ['PINGU_SMS_MODE', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_FROM_NUMBER'],
  },
  whatsapp: {
    title: 'Meta WhatsApp Cloud API',
    envVars: ['PINGU_WHATSAPP_MODE', 'META_WA_ACCESS_TOKEN', 'META_WA_PHONE_NUMBER_ID'],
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
  const handleSimChange = async (providerId: string, mode: SimulationMode) => {
    try {
      await pinguApi.setProviderSimulation(providerId, mode);
      notify('info', `Updated simulation mode for ${providerId} to ${mode}`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="card">
        <div className="section-header">
          <h3>Provider Integrations &amp; Circuit Breakers</h3>
          <span className="kpi-sub">
            Credentials are managed via server environment variables and are never exposed to the browser.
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
            return (
              <div key={p.provider_config_id} className="timeline-item" style={{ padding: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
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
                  <label>Fault-Injection Simulation Mode (MOCK testing)</label>
                  <select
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
