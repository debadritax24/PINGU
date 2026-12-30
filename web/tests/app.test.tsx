import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App.tsx';

function makeMockApi() {
  const jobs = [
    {
      id: 'ntf_001',
      policy_id: 'pol_1',
      template_id: 'tpl_1',
      recurring_schedule_id: null,
      recipient: { email: 'alice@example.com', phone_sms: '+15550001001' },
      payload: { variables: {} },
      metadata: {},
      status: 'DELIVERED',
      current_step_index: 1,
      current_retry: 0,
      delivered_channel: 'sms',
      failure_reason: null,
      last_error: null,
      scheduled_at: '2026-12-26T10:00:00.000Z',
      next_retry_at: null,
      ack_deadline_at: null,
      expires_at: null,
      completed_at: '2026-12-26T10:00:02.000Z',
      created_at: '2026-12-26T10:00:00.000Z',
      attempts: [
        {
          id: 'att_1',
          step_order: 0,
          attempt_number: 1,
          channel: 'email',
          provider_name: 'aws_ses',
          provider_msg_id: null,
          status: 'FAILED',
          error_class: 'PERMANENT_RECIPIENT',
          error_code: '550_5_1_1',
          error_message: 'Hard bounce',
          latency_ms: 15,
          created_at: '2026-12-26T10:00:01.000Z',
          updated_at: '2026-12-26T10:00:01.000Z',
        },
        {
          id: 'att_2',
          step_order: 1,
          attempt_number: 1,
          channel: 'sms',
          provider_name: 'twilio',
          provider_msg_id: 'sm_123',
          status: 'DELIVERED',
          error_class: null,
          error_code: null,
          error_message: null,
          latency_ms: 18,
          created_at: '2026-12-26T10:00:02.000Z',
          updated_at: '2026-12-26T10:00:02.000Z',
        },
      ],
      timeline: [
        {
          id: 1,
          job_id: 'ntf_001',
          attempt_id: null,
          event_type: 'FALLBACK_TRIGGERED',
          channel: 'sms',
          details: { from_channel: 'email', to_channel: 'sms' },
          occurred_at: '2026-12-26T10:00:01.500Z',
        },
      ],
    },
    {
      id: 'ntf_002',
      policy_id: 'pol_1',
      template_id: 'tpl_1',
      recurring_schedule_id: null,
      recipient: { email: 'bob@example.com' },
      payload: { variables: {} },
      metadata: {},
      status: 'SCHEDULED',
      current_step_index: 0,
      current_retry: 0,
      delivered_channel: null,
      failure_reason: null,
      last_error: null,
      scheduled_at: '2026-12-27T10:00:00.000Z',
      next_retry_at: null,
      ack_deadline_at: null,
      expires_at: null,
      completed_at: null,
      created_at: '2026-12-26T10:05:00.000Z',
      attempts: [],
      timeline: [],
    },
  ];

  const policies = [
    {
      id: 'pol_1',
      name: 'Email -> SMS',
      priority: 'HIGH',
      treat_unacked_as_failure: true,
      respect_quiet_hours: false,
      created_at: '2026-12-26T09:00:00.000Z',
      steps: [
        {
          id: 'stp_1',
          step_order: 0,
          channel: 'email',
          provider_config_id: 'prv_aws_ses',
          provider_name: 'aws_ses',
          max_retries: 1,
          base_delay_sec: 1,
          max_backoff_sec: 5,
          ack_timeout_sec: 10,
        },
      ],
    },
  ];

  const keys = [
    {
      id: 'key_1',
      tenant_id: 'ten_default_pingu',
      name: 'Default Key',
      key_prefix: 'pingu_de',
      role: 'ADMIN',
      is_active: true,
      last_used_at: null,
      expires_at: null,
      created_at: '2026-12-26T09:00:00.000Z',
      revoked_at: null,
    },
  ];

  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();

    const ok = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });

    if (url.startsWith('/v1/analytics/summary')) {
      return ok({
        total_jobs: jobs.length,
        by_status: { DELIVERED: 1, SCHEDULED: 1 },
        delivered_count: 1,
        failed_count: 0,
        fallback_rescued_count: 1,
        delivery_success_rate_pct: 100,
        fallback_recovery_rate_pct: 100,
        avg_delivery_ms: 17,
        total_attempts: 2,
        retry_attempts: 0,
        delivered_by_channel: { whatsapp: 0, sms: 1, email: 0 },
        channel_stats: {
          whatsapp: { total: 0, delivered: 0, failed: 0 },
          sms: { total: 1, delivered: 1, failed: 0 },
          email: { total: 1, delivered: 0, failed: 1 },
        },
        failure_reasons: [{ reason: '550_5_1_1', count: 1 }],
        daily_volume: [{ day: '2026-12-26', total: 2, delivered: 1, failed: 0 }],
      });
    }
    if (url.startsWith('/v1/providers/health')) {
      return ok({
        items: [
          {
            provider_config_id: 'prv_aws_ses',
            provider_name: 'aws_ses',
            channel: 'email',
            provider_mode: 'MOCK',
            configured: true,
            circuit_state: 'CLOSED',
            simulation_mode: 'NORMAL',
            consecutive_failures: 0,
            recent_error_rate: 0,
            recent_sample_count: 1,
            opened_until: null,
            last_success_at: null,
            last_error_at: null,
          },
        ],
      });
    }
    if (url === '/v1/policies' && method === 'GET') return ok({ items: policies });
    if (url === '/v1/policies' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const created = { ...policies[0], id: 'pol_new', name: body.name };
      policies.push(created);
      return ok(created, 201);
    }
    if (url.startsWith('/v1/policies/') && method === 'PATCH') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      policies[0].name = body.name;
      return ok(policies[0]);
    }
    if (url.startsWith('/v1/templates')) return ok({ items: [] });
    if (url.startsWith('/v1/schedules')) return ok({ items: [] });
    if (url.startsWith('/v1/simulator/runs')) return ok({ items: [] });
    if (url.startsWith('/v1/tenant/webhook/deliveries')) return ok({ items: [] });
    if (url === '/v1/tenant/webhook/rotate-secret' && method === 'POST') {
      return ok({ webhook_secret: 'whsec_rotated_secret_123' });
    }
    if (url.startsWith('/v1/logs')) return ok({ items: [] });
    if (url === '/v1/tenant') {
      return ok({ id: 'ten_default_pingu', name: 'PINGU Demo', webhook_url: null, created_at: '2026-12-26T00:00:00Z' });
    }
    if (url === '/v1/auth/keys' && method === 'GET') return ok({ items: keys });
    if (url === '/v1/auth/keys' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const rec = { ...keys[0], id: 'key_2', name: body.name, role: body.role };
      keys.push(rec);
      return ok({ api_key: 'pingu_secret_once_123', record: rec }, 201);
    }
    if (url.endsWith('/revoke') && method === 'POST') {
      keys[0].is_active = false;
      return ok({ id: 'key_1', revoked: true });
    }
    if (url.startsWith('/v1/notifications?') && method === 'GET') return ok({ items: jobs });
    if (url === '/v1/notifications' && method === 'POST') {
      const created = { ...jobs[1], id: 'ntf_created', status: 'DELIVERED' };
      jobs.unshift(created);
      return ok({ notification_id: created.id, status: created.status }, 202);
    }
    if (url.endsWith('/cancel') && method === 'POST') {
      jobs[1].status = 'CANCELED';
      return ok({ notification_id: 'ntf_002', status: 'CANCELED' });
    }
    if (url.startsWith('/v1/notifications/')) {
      const id = url.split('/').pop();
      return ok(jobs.find((j) => j.id === id) ?? jobs[0]);
    }
    return ok({});
  });
}

describe('PINGU SaaS Dashboard Frontend', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.location.hash = '';
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders Dashboard, toggles Dark/Light theme, and toggles mobile sidebar', async () => {
    vi.stubGlobal('fetch', makeMockApi());
    render(<App />);

    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');

    fireEvent.click(screen.getByText('Dark Mode'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

    const menuBtn = screen.getByLabelText('Toggle navigation');
    fireEvent.click(menuBtn);
    expect(document.querySelector('.sidebar')?.classList.contains('open')).toBe(true);
  });

  it('navigates across Notifications, filters, creates, cancels, and opens Details', async () => {
    vi.stubGlobal('fetch', makeMockApi());
    render(<App />);

    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));

    await waitFor(() => expect(screen.getByText('ntf_001')).toBeInTheDocument());
    expect(screen.getByText('ntf_002')).toBeInTheDocument();

    // Filter by search
    fireEvent.change(screen.getByPlaceholderText('Search ID, email, phone...'), {
      target: { value: 'alice' },
    });
    expect(screen.getByText('ntf_001')).toBeInTheDocument();
    expect(screen.queryByText('ntf_002')).not.toBeInTheDocument();

    // Clear filter and cancel ntf_002
    fireEvent.change(screen.getByPlaceholderText('Search ID, email, phone...'), {
      target: { value: '' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByText('CANCELED')).toBeInTheDocument());

    // Create notification
    fireEvent.click(screen.getByRole('button', { name: '+ Create Notification' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send Notification Now' }));
    await waitFor(() => expect(screen.getByText('ntf_created')).toBeInTheDocument());

    // Open ntf_001 details
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }));
    fireEvent.click(screen.getByText('ntf_001'));
    await waitFor(() => expect(screen.getByText('Delivery Attempts (2)')).toBeInTheDocument());
  });

  it('manages Fallback Policies, Providers, Analytics, and API Keys', async () => {
    vi.stubGlobal('fetch', makeMockApi());
    render(<App />);
    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());

    // Policies
    fireEvent.click(screen.getByRole('button', { name: 'Fallback Policies' }));
    await waitFor(() => expect(screen.getByText('Email -> SMS')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('e.g. Appointment Reminder Escalation'), {
      target: { value: 'Critical Escalation' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create Policy' }));
    await waitFor(() => expect(screen.getByText('Critical Escalation')).toBeInTheDocument());

    // Providers
    fireEvent.click(screen.getByRole('button', { name: 'Providers & Health' }));
    await waitFor(() => expect(screen.getByText('Resend Email')).toBeInTheDocument());

    // Analytics
    fireEvent.click(screen.getByRole('button', { name: 'Analytics' }));
    await waitFor(() => expect(screen.getByText('Fallback Recovery Rate')).toBeInTheDocument());

    // Settings & API keys
    fireEvent.click(screen.getByRole('button', { name: 'Settings & API Keys' }));
    await waitFor(() => expect(screen.getByText('Default Key')).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText('e.g. Billing Service'), {
      target: { value: 'CI Key' },
    });
    fireEvent.click(screen.getByRole('button', { name: '+ Generate API Key' }));
    await waitFor(() => expect(screen.getByText('pingu_secret_once_123')).toBeInTheDocument());
  });

  it('displays API error banner and empty states cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { message: 'API unreachable' } }), { status: 500 }))
    );
    render(<App />);
    await waitFor(() => expect(screen.getByText('API unreachable')).toBeInTheDocument());
  });

  it('stops Simulator polling on RECONCILIATION_REQUIRED and resets Templates form cleanly', async () => {
    let jobFetchCount = 0;
    const baseFetch = makeMockApi();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url === '/v1/simulator/run' && method === 'POST') {
          return new Response(
            JSON.stringify({
              notification_id: 'ntf_sim_f',
              scenario_id: 'F_UNKNOWN_OUTCOME',
              policy_id: 'pol_1',
              recovery_job_id: null,
              simulated: true,
            }),
            { status: 202, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === '/v1/notifications/ntf_sim_f') {
          jobFetchCount += 1;
          return new Response(
            JSON.stringify({
              id: 'ntf_sim_f',
              policy_id: 'pol_1',
              template_id: null,
              recurring_schedule_id: null,
              recipient: { email: 'uncertain@sim.pingu' },
              payload: { variables: {} },
              metadata: { is_simulator: true, scenario_id: 'F_UNKNOWN_OUTCOME' },
              status: 'RECONCILIATION_REQUIRED',
              current_step_index: 0,
              current_retry: 0,
              delivered_channel: null,
              failure_reason: null,
              last_error: 'GATEWAY_TIMEOUT_UNCERTAIN',
              scheduled_at: '2026-12-26T10:00:00.000Z',
              next_retry_at: null,
              ack_deadline_at: null,
              expires_at: null,
              completed_at: null,
              created_at: '2026-12-26T10:00:00.000Z',
              attempts: [],
              timeline: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === '/v1/templates' && method === 'GET') {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'tpl_1',
                  tenant_id: 'ten_default_pingu',
                  slug: 'custom_slug',
                  name: 'Existing Template',
                  channel_variants: { email: { subject: 'Old Subj', body: 'Old Body' } },
                  created_at: '2026-12-26T00:00:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return baseFetch(input, init);
      })
    );

    render(<App />);
    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Simulator' }));
    await waitFor(() => expect(screen.getByText('Execute Scenario')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Execute Scenario' }));

    await waitFor(() => expect(screen.getByText('Reconcile: Delivered')).toBeInTheDocument());
    const countRightAfter = jobFetchCount;
    await new Promise((r) => setTimeout(r, 800));
    expect(jobFetchCount).toBe(countRightAfter);

    // Templates resetForm clears loaded fields
    fireEvent.click(screen.getByRole('button', { name: 'Templates' }));
    await waitFor(() => expect(screen.getByText('Existing Template')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect((screen.getByLabelText('Email Subject') as HTMLInputElement).value).toBe('Old Subj');
    fireEvent.click(screen.getByRole('button', { name: 'New Template' }));
    expect((screen.getByLabelText('Email Subject') as HTMLInputElement).value).not.toBe('Old Subj');
  });

  it('supports webhook secret rotation, Sign Out, and the PINGU Sign In gate', async () => {
    vi.stubGlobal('fetch', makeMockApi());
    render(<App />);
    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Settings & API Keys' }));
    await waitFor(() => expect(screen.getByText('Outbound Webhook Deliveries (0)')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Rotate Signing Secret' }));
    await waitFor(() => expect(screen.getByText('whsec_rotated_secret_123')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(screen.getByText('PINGU Sign In')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText('Bearer API Key'), {
      target: { value: 'pingu_prod_key_123' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await waitFor(() => expect(screen.getByText('Total Notifications')).toBeInTheDocument());
  });
});
