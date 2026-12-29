import { useState } from 'react';
import {
  pinguApi,
  type Channel,
  type FallbackPolicy,
  type PolicyPriority,
} from '../api.ts';
import { StatusBadge } from '../components/UiPrimitives.tsx';

interface StepDraft {
  _key: string;
  channel: Channel;
  max_retries: number;
  base_delay_sec: number;
  max_backoff_sec: number;
  ack_timeout_sec: number;
}

const DEFAULT_STEPS: StepDraft[] = [
  { _key: 's0', channel: 'email', max_retries: 2, base_delay_sec: 5, max_backoff_sec: 30, ack_timeout_sec: 20 },
  { _key: 's1', channel: 'sms', max_retries: 2, base_delay_sec: 5, max_backoff_sec: 30, ack_timeout_sec: 20 },
  { _key: 's2', channel: 'whatsapp', max_retries: 1, base_delay_sec: 5, max_backoff_sec: 20, ack_timeout_sec: 15 },
];

export function PoliciesPage({
  policies,
  onRefresh,
  notify,
}: {
  policies: FallbackPolicy[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [priority, setPriority] = useState<PolicyPriority>('HIGH');
  const [treatUnackedAsFail, setTreatUnackedAsFail] = useState(true);
  const [respectQuietHours, setRespectQuietHours] = useState(false);
  const [steps, setSteps] = useState<StepDraft[]>(DEFAULT_STEPS);

  const loadForEdit = (pol: FallbackPolicy) => {
    setEditingId(pol.id);
    setName(pol.name);
    setPriority(pol.priority);
    setTreatUnackedAsFail(pol.treat_unacked_as_failure);
    setRespectQuietHours(pol.respect_quiet_hours);
    setSteps(
      pol.steps.map((s) => ({
        _key: s.id,
        channel: s.channel,
        max_retries: s.max_retries,
        base_delay_sec: s.base_delay_sec,
        max_backoff_sec: s.max_backoff_sec,
        ack_timeout_sec: s.ack_timeout_sec,
      }))
    );
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setPriority('HIGH');
    setTreatUnackedAsFail(true);
    setRespectQuietHours(false);
    setSteps(DEFAULT_STEPS);
  };

  const updateStep = (idx: number, patch: Partial<StepDraft>) => {
    setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || steps.length === 0) return;
    try {
      if (editingId) {
        await pinguApi.updatePolicy(editingId, {
          name: name.trim(),
          priority,
          treat_unacked_as_failure: treatUnackedAsFail,
          respect_quiet_hours: respectQuietHours,
          steps,
        });
        notify('success', `Updated policy "${name.trim()}"`);
      } else {
        await pinguApi.createPolicy({
          name: name.trim(),
          priority,
          treat_unacked_as_failure: treatUnackedAsFail,
          respect_quiet_hours: respectQuietHours,
          steps,
        });
        notify('success', `Created policy "${name.trim()}"`);
      }
      resetForm();
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (pol: FallbackPolicy) => {
    try {
      await pinguApi.deletePolicy(pol.id);
      notify('info', `Deleted policy "${pol.name}"`);
      if (editingId === pol.id) resetForm();
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="grid-asymmetric">
      <section className="card">
        <div className="section-header">
          <h3>{editingId ? 'Edit Fallback Policy' : 'Fallback Policy Builder'}</h3>
          {editingId && (
            <button className="btn btn-sm btn-ghost" onClick={resetForm}>
              New Policy
            </button>
          )}
        </div>

        <div className="form-group">
          <label>Visual Sequence Preview</label>
          <div className="flow-strip">
            {steps.map((s, i) => (
              <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <span className="flow-node">
                  {i + 1}. {s.channel.toUpperCase()} ({s.max_retries}r / {s.ack_timeout_sec}s)
                </span>
                {i < steps.length - 1 && <span style={{ color: 'var(--muted)' }}>→</span>}
              </span>
            ))}
          </div>
        </div>

        <form onSubmit={handleSave}>
          <div className="form-group">
            <label htmlFor="pol-name">Policy Name</label>
            <input
              id="pol-name"
              placeholder="e.g. Appointment Reminder Escalation"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          <div className="row-2">
            <div className="form-group">
              <label htmlFor="pol-priority">Priority</label>
              <select
                id="pol-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value as PolicyPriority)}
              >
                <option value="CRITICAL">CRITICAL</option>
                <option value="HIGH">HIGH</option>
                <option value="NORMAL">NORMAL</option>
                <option value="LOW">LOW</option>
              </select>
            </div>
            <div className="form-group">
              <label>Options</label>
              <div className="checkbox-row" style={{ paddingTop: 6 }}>
                <label htmlFor="pol-timeout-fail">
                  <input
                    id="pol-timeout-fail"
                    type="checkbox"
                    checked={treatUnackedAsFail}
                    onChange={(e) => setTreatUnackedAsFail(e.target.checked)}
                  />
                  Timeout = Fail
                </label>
                <label htmlFor="pol-quiet-hours">
                  <input
                    id="pol-quiet-hours"
                    type="checkbox"
                    checked={respectQuietHours}
                    onChange={(e) => setRespectQuietHours(e.target.checked)}
                  />
                  Quiet Hours
                </label>
              </div>
            </div>
          </div>

          {steps.map((step, idx) => (
            <div key={step._key} className="timeline-item" style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 8 }}>
                <strong>
                  {idx === 0 ? 'Primary Channel' : idx === 1 ? 'Secondary Fallback' : `Fallback #${idx + 1}`}
                </strong>
                {steps.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    Remove
                  </button>
                )}
              </div>

              <div className="row-2">
                <div className="form-group">
                  <label htmlFor={`pol-step-ch-${idx}`}>Channel</label>
                  <select
                    id={`pol-step-ch-${idx}`}
                    value={step.channel}
                    onChange={(e) => updateStep(idx, { channel: e.target.value as Channel })}
                  >
                    <option value="email">Email (Resend)</option>
                    <option value="sms">SMS (Twilio)</option>
                    <option value="whatsapp">WhatsApp (Meta)</option>
                  </select>
                </div>
                <div className="form-group">
                  <label htmlFor={`pol-step-ret-${idx}`}>Max Retries</label>
                  <input
                    id={`pol-step-ret-${idx}`}
                    type="number"
                    min={0}
                    max={10}
                    value={step.max_retries}
                    onChange={(e) => updateStep(idx, { max_retries: Number(e.target.value) })}
                  />
                </div>
              </div>

              <div className="row-2">
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor={`pol-step-delay-${idx}`}>Base Delay (sec)</label>
                  <input
                    id={`pol-step-delay-${idx}`}
                    type="number"
                    min={1}
                    value={step.base_delay_sec}
                    onChange={(e) => updateStep(idx, { base_delay_sec: Number(e.target.value) })}
                  />
                </div>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label htmlFor={`pol-step-ack-${idx}`}>ACK Timeout (sec)</label>
                  <input
                    id={`pol-step-ack-${idx}`}
                    type="number"
                    min={5}
                    value={step.ack_timeout_sec}
                    onChange={(e) => updateStep(idx, { ack_timeout_sec: Number(e.target.value) })}
                  />
                </div>
              </div>
            </div>
          ))}

          <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
            {steps.length < 3 && (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() =>
                  setSteps((prev) => [
                    ...prev,
                    {
                      _key: `s_${Date.now()}_${Math.random()}`,
                      channel: 'sms',
                      max_retries: 1,
                      base_delay_sec: 5,
                      max_backoff_sec: 30,
                      ack_timeout_sec: 20,
                    },
                  ])
                }
              >
                + Add Step
              </button>
            )}
            <button className="btn" type="submit" style={{ flex: 1 }}>
              {editingId ? 'Save Changes' : 'Create Policy'}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="section-header">
          <h3>Configured Policies ({policies.length})</h3>
        </div>
        <div className="timeline-list">
          {policies.map((pol) => (
            <div key={pol.id} className="timeline-item">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                <div>
                  <strong>{pol.name}</strong>
                  <div className="kpi-sub mono">{pol.id}</div>
                </div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <StatusBadge status={pol.priority} />
                  <button className="btn btn-sm btn-ghost" onClick={() => loadForEdit(pol)}>
                    Edit
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => void handleDelete(pol)}>
                    Delete
                  </button>
                </div>
              </div>
              <div className="flow-strip" style={{ marginTop: 10 }}>
                {pol.steps.map((s, idx) => (
                  <span key={s.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                    <span className="flow-node">
                      {s.channel.toUpperCase()} · retries:{s.max_retries} · ack:{s.ack_timeout_sec}s
                    </span>
                    {idx < pol.steps.length - 1 && <span style={{ color: 'var(--muted)' }}>→</span>}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
