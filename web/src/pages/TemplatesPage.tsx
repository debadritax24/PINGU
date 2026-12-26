import { useState } from 'react';
import { pinguApi, type NotificationTemplate } from '../api.ts';

function interpolatePreview(body: string, vars: Record<string, string>): string {
  return body.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) => vars[k] ?? `{{${k}}}`);
}

export function TemplatesPage({
  templates,
  onRefresh,
  notify,
}: {
  templates: NotificationTemplate[];
  onRefresh: () => Promise<void>;
  notify: (type: 'success' | 'error' | 'info', msg: string) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [emailSubject, setEmailSubject] = useState('Update for {{customer_name}}');
  const [emailBody, setEmailBody] = useState('Hi {{customer_name}}, your reference {{reference}} is ready.');
  const [smsBody, setSmsBody] = useState('PINGU: Hi {{customer_name}}, ref {{reference}}.');
  const [waTemplateId, setWaTemplateId] = useState('wa_notice_v1');
  const [waBody, setWaBody] = useState('Hi {{customer_name}}, ref {{reference}}.');
  const [previewName, setPreviewName] = useState('Alex');
  const [previewRef, setPreviewRef] = useState('INV-2026-441');

  const loadForEdit = (t: NotificationTemplate) => {
    setEditingId(t.id);
    setName(t.name);
    setSlug(t.slug);
    setEmailSubject(t.channel_variants.email?.subject ?? '');
    setEmailBody(t.channel_variants.email?.body ?? '');
    setSmsBody(t.channel_variants.sms?.body ?? '');
    setWaTemplateId(t.channel_variants.whatsapp?.provider_template_id ?? '');
    setWaBody(t.channel_variants.whatsapp?.body ?? '');
  };

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setSlug('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const channel_variants = {
      email: { subject: emailSubject, body: emailBody },
      sms: { body: smsBody },
      whatsapp: { provider_template_id: waTemplateId || undefined, body: waBody },
    };

    try {
      if (editingId) {
        await pinguApi.updateTemplate(editingId, { name, slug, channel_variants });
        notify('success', `Updated template "${name}"`);
      } else {
        await pinguApi.createTemplate({ name, slug, channel_variants });
        notify('success', `Created template "${name}"`);
      }
      resetForm();
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (t: NotificationTemplate) => {
    try {
      await pinguApi.deleteTemplate(t.id);
      notify('info', `Deleted template "${t.name}"`);
      if (editingId === t.id) resetForm();
      await onRefresh();
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const previewVars = { customer_name: previewName, reference: previewRef, amount: 'INR 2,499' };

  return (
    <div className="grid-asymmetric">
      <section className="card">
        <div className="section-header">
          <h3>{editingId ? 'Edit Template' : 'Create Template'}</h3>
          {editingId && (
            <button className="btn btn-sm btn-ghost" onClick={resetForm}>
              New Template
            </button>
          )}
        </div>
        <form onSubmit={handleSave}>
          <div className="row-2">
            <div className="form-group">
              <label>Template Name</label>
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="form-group">
              <label>Slug</label>
              <input
                placeholder="e.g. invoice_paid"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                required
              />
            </div>
          </div>
          <div className="form-group">
            <label>Email Subject</label>
            <input value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} />
          </div>
          <div className="form-group">
            <label>Email Body</label>
            <textarea rows={2} value={emailBody} onChange={(e) => setEmailBody(e.target.value)} />
          </div>
          <div className="form-group">
            <label>SMS Body</label>
            <textarea rows={2} value={smsBody} onChange={(e) => setSmsBody(e.target.value)} />
          </div>
          <div className="row-2">
            <div className="form-group">
              <label>WhatsApp Template ID</label>
              <input value={waTemplateId} onChange={(e) => setWaTemplateId(e.target.value)} />
            </div>
            <div className="form-group">
              <label>WhatsApp Body</label>
              <input value={waBody} onChange={(e) => setWaBody(e.target.value)} />
            </div>
          </div>

          <div className="timeline-item" style={{ marginBottom: 12 }}>
            <div className="kpi-label">Live Variable Preview</div>
            <div className="row-2" style={{ marginTop: 6, marginBottom: 8 }}>
              <input
                placeholder="customer_name"
                value={previewName}
                onChange={(e) => setPreviewName(e.target.value)}
              />
              <input
                placeholder="reference"
                value={previewRef}
                onChange={(e) => setPreviewRef(e.target.value)}
              />
            </div>
            <div className="kpi-sub">
              <strong>Email:</strong> {interpolatePreview(emailBody, previewVars)}
            </div>
            <div className="kpi-sub">
              <strong>SMS:</strong> {interpolatePreview(smsBody, previewVars)}
            </div>
          </div>

          <button className="btn" type="submit" style={{ width: '100%' }}>
            {editingId ? 'Save Template' : 'Create Template'}
          </button>
        </form>
      </section>

      <section className="card">
        <div className="section-header">
          <h3>Notification Templates ({templates.length})</h3>
        </div>
        <div className="timeline-list">
          {templates.map((t) => (
            <div key={t.id} className="timeline-item">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div>
                  <strong>{t.name}</strong>
                  <div className="kpi-sub mono">
                    {t.id} · slug: {t.slug}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="btn btn-sm btn-ghost" onClick={() => loadForEdit(t)}>
                    Edit
                  </button>
                  <button className="btn btn-sm btn-danger" onClick={() => void handleDelete(t)}>
                    Delete
                  </button>
                </div>
              </div>
              <div className="kpi-sub" style={{ marginTop: 8 }}>
                Channels configured: {Object.keys(t.channel_variants).join(', ').toUpperCase()}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
