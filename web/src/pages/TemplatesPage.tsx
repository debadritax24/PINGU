import { useState } from 'react';
import { interpolateTemplate } from '../../../src/shared/template.ts';
import { pinguApi, type NotificationTemplate } from '../api.ts';

const DEFAULT_EMAIL_SUBJECT = 'Update for {{customer_name}}';
const DEFAULT_EMAIL_BODY = 'Hi {{customer_name}}, your reference {{reference}} is ready.';
const DEFAULT_SMS_BODY = 'PINGU: Hi {{customer_name}}, ref {{reference}}.';
const DEFAULT_WA_TEMPLATE_ID = 'wa_notice_v1';
const DEFAULT_WA_BODY = 'Hi {{customer_name}}, ref {{reference}}.';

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
  const [emailSubject, setEmailSubject] = useState(DEFAULT_EMAIL_SUBJECT);
  const [emailBody, setEmailBody] = useState(DEFAULT_EMAIL_BODY);
  const [smsBody, setSmsBody] = useState(DEFAULT_SMS_BODY);
  const [waTemplateId, setWaTemplateId] = useState(DEFAULT_WA_TEMPLATE_ID);
  const [waBody, setWaBody] = useState(DEFAULT_WA_BODY);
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
    setEmailSubject(DEFAULT_EMAIL_SUBJECT);
    setEmailBody(DEFAULT_EMAIL_BODY);
    setSmsBody(DEFAULT_SMS_BODY);
    setWaTemplateId(DEFAULT_WA_TEMPLATE_ID);
    setWaBody(DEFAULT_WA_BODY);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const channel_variants: NotificationTemplate['channel_variants'] = {};
    if (emailBody.trim()) {
      channel_variants.email = {
        ...(emailSubject.trim() ? { subject: emailSubject.trim() } : {}),
        body: emailBody.trim(),
      };
    }
    if (smsBody.trim()) {
      channel_variants.sms = { body: smsBody.trim() };
    }
    if (waBody.trim()) {
      channel_variants.whatsapp = {
        ...(waTemplateId.trim() ? { provider_template_id: waTemplateId.trim() } : {}),
        body: waBody.trim(),
      };
    }
    if (Object.keys(channel_variants).length === 0) {
      notify('error', 'Configure at least one channel body.');
      return;
    }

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
            <button className="btn btn-sm btn-ghost" type="button" onClick={resetForm}>
              New Template
            </button>
          )}
        </div>
        <form onSubmit={handleSave}>
          <div className="row-2">
            <div className="form-group">
              <label htmlFor="tpl-name">Template Name</label>
              <input id="tpl-name" value={name} onChange={(e) => setName(e.target.value)} required />
            </div>
            <div className="form-group">
              <label htmlFor="tpl-slug">Slug</label>
              <input
                id="tpl-slug"
                placeholder="e.g. invoice_paid"
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                required
              />
            </div>
          </div>
          <div className="form-group">
            <label htmlFor="tpl-email-subj">Email Subject</label>
            <input
              id="tpl-email-subj"
              value={emailSubject}
              onChange={(e) => setEmailSubject(e.target.value)}
            />
          </div>
          <div className="form-group">
            <label htmlFor="tpl-email-body">Email Body</label>
            <textarea
              id="tpl-email-body"
              rows={2}
              value={emailBody}
              onChange={(e) => setEmailBody(e.target.value)}
            />
          </div>
          <div className="form-group">
            <label htmlFor="tpl-sms-body">SMS Body</label>
            <textarea
              id="tpl-sms-body"
              rows={2}
              value={smsBody}
              onChange={(e) => setSmsBody(e.target.value)}
            />
          </div>
          <div className="row-2">
            <div className="form-group">
              <label htmlFor="tpl-wa-id">WhatsApp Template ID</label>
              <input
                id="tpl-wa-id"
                value={waTemplateId}
                onChange={(e) => setWaTemplateId(e.target.value)}
              />
            </div>
            <div className="form-group">
              <label htmlFor="tpl-wa-body">WhatsApp Body</label>
              <input
                id="tpl-wa-body"
                value={waBody}
                onChange={(e) => setWaBody(e.target.value)}
              />
            </div>
          </div>

          <div className="timeline-item" style={{ marginBottom: 12 }}>
            <div className="kpi-label">Live Variable Preview</div>
            <div className="row-2" style={{ marginTop: 6, marginBottom: 8 }}>
              <input
                aria-label="Preview customer_name"
                placeholder="customer_name"
                value={previewName}
                onChange={(e) => setPreviewName(e.target.value)}
              />
              <input
                aria-label="Preview reference"
                placeholder="reference"
                value={previewRef}
                onChange={(e) => setPreviewRef(e.target.value)}
              />
            </div>
            <div className="kpi-sub">
              <strong>Email:</strong> {interpolateTemplate(emailBody, previewVars)}
            </div>
            <div className="kpi-sub">
              <strong>SMS:</strong> {interpolateTemplate(smsBody, previewVars)}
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
                  <button className="btn btn-sm btn-ghost" type="button" onClick={() => loadForEdit(t)}>
                    Edit
                  </button>
                  <button className="btn btn-sm btn-danger" type="button" onClick={() => void handleDelete(t)}>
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
