import { useEffect, useState } from 'react';
import {
  pinguApi,
  type FallbackPolicy,
  type NotificationJob,
  type ProviderHealth,
} from '../api.ts';
import { EmptyState, StatusBadge } from '../components/UiPrimitives.tsx';

export interface SimulatorScenario {
  id: string;
  code: string;
  title: string;
  description: string;
}

export const SIMULATOR_SCENARIOS: SimulatorScenario[] = [
  {
    id: 'A_EMAIL_SUCCESS',
    code: 'A',
    title: 'Email Succeeds Immediately',
    description: 'Primary Email channel delivers cleanly with zero fallback.',
  },
  {
    id: 'B_EMAIL_FAIL_SMS_OK',
    code: 'B',
    title: 'Email Fails → SMS Succeeds',
    description: 'Email bounces permanently (550_5_1_1); PINGU switches immediately to SMS.',
  },
  {
    id: 'C_EMAIL_SMS_FAIL_WA_OK',
    code: 'C',
    title: 'Email → SMS Fail → WhatsApp Succeeds',
    description: 'Both Email and SMS fail permanently; WhatsApp rescues delivery.',
  },
  {
    id: 'D_ALL_FAIL',
    code: 'D',
    title: 'All Channels Fail',
    description: 'All 3 channels fail; job terminates cleanly as FAILED (ALL_CHANNELS_EXHAUSTED).',
  },
  {
    id: 'E_RETRY_RECOVER',
    code: 'E',
    title: 'Transient Failure → Retry Recovery',
    description: 'Email fails with 503_TIMEOUT on attempt #1, schedules backoff retry, succeeds on #2.',
  },
  {
    id: 'F_UNKNOWN_OUTCOME',
    code: 'F',
    title: 'Timeout with Unknown Outcome',
    description: 'Provider request times out ambiguously; pauses in RECONCILIATION_REQUIRED.',
  },
  {
    id: 'G_RESTART_RECOVERY',
    code: 'G',
    title: 'Server Restart During AWAITING_ACK',
    description: 'Simulates restart recovery re-arming ACK deadline and falling back on timeout.',
  },
  {
    id: 'H_CIRCUIT_BREAKER_RECOVERY',
    code: 'H',
    title: 'Circuit Breaker Open & Recovery',
    description: 'Email circuit opens (bypasses to SMS), then resets to CLOSED and recovers.',
  },
];

export function SimulatorPage({
  policies,
  providers,
  simulatorRuns,
  onSelectJob,
  onRefresh,
  notify,
}: {
  policies: FallbackPolicy[];
  providers: ProviderHealth[];
  simulatorRuns: NotificationJob[];
  onSelectJob: (id: string) => void;
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [scenarioId, setScenarioId] = useState(SIMULATOR_SCENARIOS[2].id);
  const [policyId, setPolicyId] = useState(
    policies.find((p) => p.id === 'pol_sim_email_sms_wa')?.id ?? policies[0]?.id ?? ''
  );
  const [email, setEmail] = useState('alex@sim.pingu');
  const [phone, setPhone] = useState('+15550001001');
  const [customMsg, setCustomMsg] = useState('');
  const [activeJob, setActiveJob] = useState<NotificationJob | null>(null);
  const [recoveryJob, setRecoveryJob] = useState<NotificationJob | null>(null);
  const [running, setRunning] = useState(false);

  const hasRealProvider = providers.some((p) => p.provider_mode === 'REAL');

  useEffect(() => {
    if (policies.length > 0 && !policies.some((p) => p.id === policyId)) {
      setPolicyId(policies.find((p) => p.id === 'pol_sim_email_sms_wa')?.id ?? policies[0].id);
    }
  }, [policies, policyId]);

  useEffect(() => {
    const isTerminal = (status?: string) =>
      status === 'DELIVERED' ||
      status === 'FAILED' ||
      status === 'EXPIRED' ||
      status === 'CANCELED' ||
      status === 'RECONCILIATION_REQUIRED';

    const activePending = activeJob && !isTerminal(activeJob.status);
    const recoveryPending = recoveryJob && !isTerminal(recoveryJob.status);
    if (!activePending && !recoveryPending) {
      return;
    }

    const timer = setInterval(() => {
      const tasks: Promise<void>[] = [];
      if (activePending && activeJob) {
        tasks.push(
          pinguApi
            .getJob(activeJob.id)
            .then((fresh) => {
              setActiveJob(fresh);
              if (isTerminal(fresh.status)) {
                void onRefresh();
              }
            })
            .catch(() => {})
        );
      }
      if (recoveryPending && recoveryJob) {
        tasks.push(
          pinguApi
            .getJob(recoveryJob.id)
            .then((fresh) => {
              setRecoveryJob(fresh);
              if (isTerminal(fresh.status)) {
                void onRefresh();
              }
            })
            .catch(() => {})
        );
      }
      void Promise.all(tasks);
    }, 350);
    return () => clearInterval(timer);
  }, [activeJob?.id, activeJob?.status, recoveryJob?.id, recoveryJob?.status, onRefresh]);

  const handleRun = async () => {
    setRunning(true);
    try {
      const res = await pinguApi.runSimulator({
        scenario_id: scenarioId,
        policy_id: policyId || undefined,
        recipient: { email, phone_sms: phone, phone_whatsapp: phone },
        custom_message: customMsg || undefined,
      });
      const detail = await pinguApi.getJob(res.notification_id);
      setActiveJob(detail);
      if (res.recovery_job_id) {
        const recDetail = await pinguApi.getJob(res.recovery_job_id);
        setRecoveryJob(recDetail);
      } else {
        setRecoveryJob(null);
      }
      notify('info', `Simulator started scenario ${scenarioId} (${res.notification_id})`);
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleReset = async () => {
    try {
      await pinguApi.resetSimulator();
      setActiveJob(null);
      setRecoveryJob(null);
      notify('success', 'Reset all MOCK provider circuit breakers to NORMAL / CLOSED.');
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div
        className="card"
        style={{
          borderColor: 'rgba(59, 130, 246, 0.35)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <strong>Live Fallback Simulator</strong>
            <span className="badge badge-blue">SIMULATED / MOCK ENGINE</span>
          </div>
          <div className="kpi-sub">
            Executes the real NotificationOrchestrator, FallbackPolicy engine, and SQLite persistence in MOCK mode.
            {hasRealProvider && ' (Warning: a channel is in REAL mode — simulator execution is blocked for safety.)'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-sm btn-ghost" onClick={() => void handleReset()}>
            Reset Providers
          </button>
          <button
            className="btn btn-sm"
            disabled={running || hasRealProvider}
            onClick={() => void handleRun()}
          >
            {running ? 'Running...' : 'Run Scenario'}
          </button>
        </div>
      </div>

      <div className="grid-asymmetric">
        {/* Left: Scenario Picker & Config */}
        <section className="card">
          <div className="section-header">
            <h3>Scenarios (A–H)</h3>
          </div>
          <div className="timeline-list" style={{ marginBottom: 14 }}>
            {SIMULATOR_SCENARIOS.map((sc) => (
              <button
                key={sc.id}
                type="button"
                onClick={() => setScenarioId(sc.id)}
                className="timeline-item"
                style={{
                  textAlign: 'left',
                  cursor: 'pointer',
                  borderColor: scenarioId === sc.id ? 'var(--accent)' : 'var(--border)',
                  background: scenarioId === sc.id ? 'var(--accent-soft)' : 'var(--panel-2)',
                }}
              >
                <div style={{ fontWeight: 600 }}>
                  {sc.code}. {sc.title}
                </div>
                <div className="kpi-sub">{sc.description}</div>
              </button>
            ))}
          </div>

          <div className="form-group">
            <label htmlFor="sim-policy">Fallback Policy</label>
            <select id="sim-policy" value={policyId} onChange={(e) => setPolicyId(e.target.value)}>
              {policies.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>

          <div className="row-2">
            <div className="form-group">
              <label htmlFor="sim-email">Base Email</label>
              <input id="sim-email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </div>
            <div className="form-group">
              <label htmlFor="sim-phone">Base Phone</label>
              <input id="sim-phone" value={phone} onChange={(e) => setPhone(e.target.value)} />
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="sim-custom-msg">Custom Message (optional)</label>
            <input
              id="sim-custom-msg"
              placeholder="Override template message..."
              value={customMsg}
              onChange={(e) => setCustomMsg(e.target.value)}
            />
          </div>

          <button
            className="btn"
            style={{ width: '100%' }}
            disabled={running || hasRealProvider}
            onClick={() => void handleRun()}
          >
            {running ? 'Running...' : 'Execute Scenario'}
          </button>
        </section>

        {/* Right: Live Visualization & Execution History */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <section className="card">
            <div className="section-header">
              <h3>Live Execution Visualization</h3>
              {activeJob && <StatusBadge status={activeJob.status} />}
            </div>

            {!activeJob ? (
              <EmptyState message="Select a scenario on the left and click Execute Scenario to watch live fallback orchestration." />
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <div className="flow-strip">
                  <span className="flow-node">
                    Job: <span className="mono">{activeJob.id}</span>
                  </span>
                  <span style={{ color: 'var(--muted)' }}>→</span>
                  <span className="flow-node">
                    Step #{activeJob.current_step_index + 1} · Retry #{activeJob.current_retry}
                  </span>
                  <span style={{ color: 'var(--muted)' }}>→</span>
                  <span className="flow-node">
                    Outcome:{' '}
                    {activeJob.delivered_channel
                      ? `DELIVERED (${activeJob.delivered_channel.toUpperCase()})`
                      : activeJob.status}
                  </span>
                </div>

                {activeJob.status === 'RECONCILIATION_REQUIRED' && (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      className="btn btn-sm"
                      onClick={() =>
                        void pinguApi
                          .reconcileNotification(activeJob.id, 'delivered', 'Simulator confirmed')
                          .then(() => pinguApi.getJob(activeJob.id))
                          .then((fresh) => {
                            setActiveJob(fresh);
                            return onRefresh();
                          })
                          .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                      }
                    >
                      Reconcile: Delivered
                    </button>
                    <button
                      className="btn btn-sm btn-danger"
                      onClick={() =>
                        void pinguApi
                          .reconcileNotification(activeJob.id, 'failed', 'Simulator confirmed failed')
                          .then(() => pinguApi.getJob(activeJob.id))
                          .then((fresh) => {
                            setActiveJob(fresh);
                            return onRefresh();
                          })
                          .catch((err) => notify('error', err instanceof Error ? err.message : String(err)))
                      }
                    >
                      Reconcile: Failed (Advance Fallback)
                    </button>
                  </div>
                )}

                <div className="timeline-list">
                  {(activeJob.attempts ?? []).map((att) => (
                    <div key={att.id} className="timeline-item">
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <strong>
                          Step {att.step_order + 1} · {att.channel.toUpperCase()} · Attempt #
                          {att.attempt_number}
                        </strong>
                        <StatusBadge status={att.status} />
                      </div>
                      <div className="kpi-sub mono">
                        id: {att.id} · latency: {att.latency_ms ?? 0}ms
                      </div>
                      {att.error_message && (
                        <div style={{ color: 'var(--red)', fontSize: '0.82rem', marginTop: 4 }}>
                          [{att.error_class} / {att.error_code}] {att.error_message}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {recoveryJob && (
                  <div className="timeline-item" style={{ borderColor: 'var(--accent)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                      <strong>
                        Circuit Recovery Probe:{' '}
                        <button
                          type="button"
                          className="table-link-btn mono"
                          onClick={() => onSelectJob(recoveryJob.id)}
                        >
                          {recoveryJob.id}
                        </button>
                      </strong>
                      <StatusBadge status={recoveryJob.status} />
                    </div>
                    <div className="kpi-sub">
                      Delivered via:{' '}
                      {recoveryJob.delivered_channel ? recoveryJob.delivered_channel.toUpperCase() : 'pending'}
                    </div>
                  </div>
                )}
              </div>
            )}
          </section>

          <section className="card">
            <div className="section-header">
              <h3>Simulator Execution History ({simulatorRuns.length})</h3>
            </div>
            {simulatorRuns.length === 0 ? (
              <EmptyState message="No simulator runs recorded yet." />
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Scenario</th>
                      <th>Job ID</th>
                      <th>Status</th>
                      <th>Channel</th>
                      <th>Started</th>
                    </tr>
                  </thead>
                  <tbody>
                    {simulatorRuns.slice(0, 10).map((run) => (
                      <tr key={run.id} className="clickable">
                        <td>
                          <span className="badge badge-blue">SIM</span>{' '}
                          {String(run.metadata['scenario_id'] ?? 'SIM')}
                        </td>
                        <td className="mono">
                          <button
                            type="button"
                            className="table-link-btn mono"
                            onClick={() => onSelectJob(run.id)}
                          >
                            {run.id}
                          </button>
                        </td>
                        <td>
                          <StatusBadge status={run.status} />
                        </td>
                        <td>{run.delivered_channel ? run.delivered_channel.toUpperCase() : '—'}</td>
                        <td>{new Date(run.created_at).toLocaleTimeString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
