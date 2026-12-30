import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getApiKey,
  pinguApi,
  setApiKey,
  type AnalyticsSummary,
  type ApiKeyRecord,
  type DeliveryLog,
  type FallbackPolicy,
  type NotificationJob,
  type NotificationTemplate,
  type OutboundWebhookDelivery,
  type ProviderHealth,
  type RecurringSchedule,
  type TenantInfo,
} from './api.ts';
import {
  ErrorBanner,
  LoadingSkeleton,
  PinguLogo,
  SectionStoryBanner,
  ToastStack,
  type ToastItem,
} from './components/UiPrimitives.tsx';
import { AnalyticsPage } from './pages/AnalyticsPage.tsx';
import { DashboardOverview } from './pages/DashboardOverview.tsx';
import { LogsPage } from './pages/LogsPage.tsx';
import { NotificationDetailsPage } from './pages/NotificationDetailsPage.tsx';
import { NotificationsPage } from './pages/NotificationsPage.tsx';
import { PoliciesPage } from './pages/PoliciesPage.tsx';
import { ProvidersPage } from './pages/ProvidersPage.tsx';
import { SchedulingPage } from './pages/SchedulingPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SimulatorPage } from './pages/SimulatorPage.tsx';
import { TemplatesPage } from './pages/TemplatesPage.tsx';

type PageId =
  | 'dashboard'
  | 'notifications'
  | 'details'
  | 'scheduling'
  | 'simulator'
  | 'policies'
  | 'providers'
  | 'templates'
  | 'analytics'
  | 'logs'
  | 'settings';

const PAGE_LABELS: Record<PageId, { group: string; title: string; storyTitle: string; storySub: string; variant: 'shore' | 'desk' }> = {
  dashboard: {
    group: 'Operations',
    title: 'Dashboard',
    storyTitle: 'Shoreline Overview',
    storySub: 'Scheduled delivery health and fallback orchestration.',
    variant: 'shore',
  },
  notifications: {
    group: 'Operations',
    title: 'Notifications',
    storyTitle: 'Dispatch Desk',
    storySub: 'Every message queued, tracked, and delivered with care.',
    variant: 'desk',
  },
  details: {
    group: 'Operations',
    title: 'Notification Details',
    storyTitle: 'Message Journey',
    storySub: 'Follow every attempt, retry, and fallback hop from origin to delivery.',
    variant: 'shore',
  },
  scheduling: {
    group: 'Operations',
    title: 'Scheduling',
    storyTitle: 'Quiet Clockwork',
    storySub: 'Time-zone aware schedules and cron routines running reliably.',
    variant: 'desk',
  },
  simulator: {
    group: 'Lab',
    title: 'Simulator',
    storyTitle: 'Flight Test Lab',
    storySub: 'Test Email -> SMS -> WhatsApp failover paths safely in MOCK mode.',
    variant: 'shore',
  },
  policies: {
    group: 'Orchestration',
    title: 'Fallback Policies',
    storyTitle: 'Routing Playbook',
    storySub: 'Define calm, deterministic channel chains when a primary path falters.',
    variant: 'desk',
  },
  templates: {
    group: 'Orchestration',
    title: 'Templates',
    storyTitle: 'Letterpress Studio',
    storySub: 'Craft channel-tailored copy with live variable previews.',
    variant: 'desk',
  },
  providers: {
    group: 'Infrastructure',
    title: 'Providers & Health',
    storyTitle: 'Signal Watchtower',
    storySub: 'Monitor Resend, Twilio, and Meta Cloud circuits in real time.',
    variant: 'shore',
  },
  analytics: {
    group: 'Observability',
    title: 'Analytics',
    storyTitle: 'Delivery Almanac',
    storySub: 'Success rates, recovery trends, and latency observed from persisted logs.',
    variant: 'shore',
  },
  logs: {
    group: 'Observability',
    title: 'System Logs',
    storyTitle: 'Immutable Chronicle',
    storySub: 'Every lifecycle transition and webhook receipt recorded in order.',
    variant: 'desk',
  },
  settings: {
    group: 'Workspace',
    title: 'Settings & API Keys',
    storyTitle: 'Workspace Vault',
    storySub: 'Manage tenant keys, outbound webhooks, and preferences securely.',
    variant: 'desk',
  },
};

const VALID_PAGES = new Set<PageId>([
  'dashboard',
  'notifications',
  'details',
  'scheduling',
  'simulator',
  'policies',
  'providers',
  'templates',
  'analytics',
  'logs',
  'settings',
]);

function readPageFromHash(): PageId {
  try {
    const parts = window.location.hash.replace(/^#\/?/, '').split('/');
    const raw = parts[0] as PageId;
    if (raw === 'details' && !parts[1]) return 'notifications';
    return VALID_PAGES.has(raw) ? raw : 'dashboard';
  } catch {
    return 'dashboard';
  }
}

export default function App() {
  const [hasSessionKey, setHasSessionKey] = useState<boolean>(() => Boolean(getApiKey()));
  const [loginKeyInput, setLoginKeyInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  const [page, setPage] = useState<PageId>(() => readPageFromHash());
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      return window.localStorage.getItem('pingu_theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [defaultTimezone, setDefaultTimezone] = useState(() => {
    try {
      return window.localStorage.getItem('pingu_tz') || 'UTC';
    } catch {
      return 'UTC';
    }
  });

  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [providers, setProviders] = useState<ProviderHealth[]>([]);
  const [policies, setPolicies] = useState<FallbackPolicy[]>([]);
  const [templates, setTemplates] = useState<NotificationTemplate[]>([]);
  const [jobs, setJobs] = useState<NotificationJob[]>([]);
  const [selectedJob, setSelectedJob] = useState<NotificationJob | null>(null);
  const [schedules, setSchedules] = useState<RecurringSchedule[]>([]);
  const [simulatorRuns, setSimulatorRuns] = useState<NotificationJob[]>([]);
  const [logs, setLogs] = useState<DeliveryLog[]>([]);
  const [tenant, setTenant] = useState<TenantInfo | null>(null);
  const [apiKeys, setApiKeys] = useState<ApiKeyRecord[]>([]);
  const [webhookDeliveries, setWebhookDeliveries] = useState<OutboundWebhookDelivery[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const selectedJobIdRef = useRef<string | null>(null);
  selectedJobIdRef.current = selectedJob?.id ?? null;
  const isRefreshingRef = useRef(false);
  const toastTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    return () => {
      for (const timer of toastTimersRef.current) {
        clearTimeout(timer);
      }
      toastTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const onHashChange = () => {
      const next = readPageFromHash();
      setPage(next);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      window.localStorage.setItem('pingu_theme', theme);
    } catch {
      // ignore
    }
  }, [theme]);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNavOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  const notify = useCallback((type: ToastItem['type'], message: string) => {
    const id = `${Date.now()}_${Math.random()}`;
    setToasts((prev) => [...prev.slice(-3), { id, type, message }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(timer);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
    toastTimersRef.current.add(timer);
  }, []);

  const refreshAll = useCallback(async () => {
    if (!getApiKey()) {
      setHasSessionKey(false);
      setLoading(false);
      return;
    }
    if (isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    try {
      const [an, pr, po, tp, jb, sc, lg, tn, ak, sim, wd] = await Promise.all([
        pinguApi.getAnalytics(),
        pinguApi.listProviders(),
        pinguApi.listPolicies(),
        pinguApi.listTemplates(),
        pinguApi.listJobs(),
        pinguApi.listSchedules(),
        pinguApi.listLogs({ limit: 150 }),
        pinguApi.getTenant(),
        pinguApi.listApiKeys(),
        pinguApi.listSimulatorRuns(),
        pinguApi.listWebhookDeliveries(),
      ]);
      setAnalytics(an);
      setProviders(pr.items);
      setPolicies(po.items);
      setTemplates(tp.items);
      setJobs(jb.items);
      setSchedules(sc.items);
      setLogs(lg.items);
      setTenant(tn);
      setApiKeys(ak.items);
      setSimulatorRuns(sim.items);
      setWebhookDeliveries(wd.items);
      setErrorMsg(null);

      const targetJobId =
        selectedJobIdRef.current ??
        (() => {
          try {
            const parts = window.location.hash.replace(/^#\/?/, '').split('/');
            return parts[0] === 'details' ? parts[1] || null : null;
          } catch {
            return null;
          }
        })();

      if (targetJobId) {
        const fresh = await pinguApi.getJob(targetJobId);
        setSelectedJob(fresh);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      isRefreshingRef.current = false;
      setLoading(false);
    }
  }, []);

  const refreshLive = useCallback(async () => {
    if (!getApiKey() || isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    try {
      const [an, pr, jb, lg, sim] = await Promise.all([
        pinguApi.getAnalytics(),
        pinguApi.listProviders(),
        pinguApi.listJobs(),
        pinguApi.listLogs({ limit: 150 }),
        pinguApi.listSimulatorRuns(),
      ]);
      setAnalytics(an);
      setProviders(pr.items);
      setJobs(jb.items);
      setLogs(lg.items);
      setSimulatorRuns(sim.items);
      setErrorMsg(null);

      const targetJobId =
        selectedJobIdRef.current ??
        (() => {
          try {
            const parts = window.location.hash.replace(/^#\/?/, '').split('/');
            return parts[0] === 'details' ? parts[1] || null : null;
          } catch {
            return null;
          }
        })();

      if (targetJobId) {
        const fresh = await pinguApi.getJob(targetJobId);
        setSelectedJob(fresh);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      isRefreshingRef.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAll();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshLive();
    }, 8000);
    return () => clearInterval(timer);
  }, [refreshAll, refreshLive]);

  const openJobDetails = async (jobId: string) => {
    try {
      const detail = await pinguApi.getJob(jobId);
      setSelectedJob(detail);
      setPage('details');
      setMobileNavOpen(false);
      try {
        window.location.hash = `#/details/${jobId}`;
      } catch {
        // ignore
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err));
    }
  };

  const navigate = (next: PageId) => {
    setPage(next);
    setMobileNavOpen(false);
    try {
      window.location.hash = `#/${next}`;
    } catch {
      // ignore
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    const candidate = loginKeyInput.trim();
    if (!candidate) return;
    setLoginSubmitting(true);
    setLoginError(null);
    setApiKey(candidate);
    try {
      await pinguApi.getTenant();
      setLoginKeyInput('');
      setHasSessionKey(true);
      setLoading(true);
      await refreshAll();
    } catch (err) {
      setApiKey('');
      setHasSessionKey(false);
      setLoginError(err instanceof Error ? err.message : 'Invalid API key');
    } finally {
      setLoginSubmitting(false);
    }
  };

  const handleSignOut = () => {
    setApiKey('');
    setHasSessionKey(false);
    setTenant(null);
    setApiKeys([]);
    setJobs([]);
    setSelectedJob(null);
    setPage('dashboard');
    try {
      window.location.hash = '';
    } catch {
      // ignore
    }
  };

  const meta = PAGE_LABELS[page];

  if (!hasSessionKey) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: 'var(--bg)',
        }}
      >
        <section className="card" style={{ width: '100%', maxWidth: 420 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
            <img src="/pingu-mascot.jpg" alt="PINGU mascot" className="mascot-thumb" />
            <div>
              <h1 style={{ margin: 0, fontSize: '1.25rem' }}>PINGU Sign In</h1>
              <div className="kpi-sub">Enter your tenant Bearer API key to access the console.</div>
            </div>
          </div>
          {loginError && <ErrorBanner message={loginError} />}
          <form onSubmit={handleSignIn}>
            <div className="form-group">
              <label htmlFor="login-api-key">Bearer API Key</label>
              <input
                id="login-api-key"
                type="password"
                placeholder="pingu_..."
                value={loginKeyInput}
                onChange={(e) => setLoginKeyInput(e.target.value)}
                required
              />
            </div>
            <button className="btn" type="submit" disabled={loginSubmitting} style={{ width: '100%' }}>
              {loginSubmitting ? 'Verifying...' : 'Sign In'}
            </button>
          </form>
        </section>
      </div>
    );
  }

  return (
    <div className="layout">
      <div
        className={`mobile-backdrop ${mobileNavOpen ? 'open' : ''}`}
        onClick={() => setMobileNavOpen(false)}
        aria-hidden="true"
      />
      <aside className={`sidebar ${mobileNavOpen ? 'open' : ''}`}>
        <div>
          <div className="brand-row">
            <PinguLogo />
            <div>
              <div className="brand-title">PINGU</div>
              <div className="brand-sub">Never Miss a Message.</div>
            </div>
          </div>

          <nav className="nav-group" aria-label="Main navigation">
            <div className="nav-section-label">Operations</div>
            <button
              className={`nav-item ${page === 'dashboard' ? 'active' : ''}`}
              onClick={() => navigate('dashboard')}
            >
              Dashboard
            </button>
            <button
              className={`nav-item ${page === 'notifications' || page === 'details' ? 'active' : ''}`}
              onClick={() => navigate('notifications')}
            >
              Notifications
            </button>
            <button
              className={`nav-item ${page === 'scheduling' ? 'active' : ''}`}
              onClick={() => navigate('scheduling')}
            >
              Scheduling
            </button>
            <button
              className={`nav-item ${page === 'simulator' ? 'active' : ''}`}
              onClick={() => navigate('simulator')}
            >
              Simulator
            </button>

            <div className="nav-section-label">Orchestration</div>
            <button
              className={`nav-item ${page === 'policies' ? 'active' : ''}`}
              onClick={() => navigate('policies')}
            >
              Fallback Policies
            </button>
            <button
              className={`nav-item ${page === 'templates' ? 'active' : ''}`}
              onClick={() => navigate('templates')}
            >
              Templates
            </button>

            <div className="nav-section-label">Infrastructure</div>
            <button
              className={`nav-item ${page === 'providers' ? 'active' : ''}`}
              onClick={() => navigate('providers')}
            >
              Providers &amp; Health
            </button>

            <div className="nav-section-label">Observability</div>
            <button
              className={`nav-item ${page === 'analytics' ? 'active' : ''}`}
              onClick={() => navigate('analytics')}
            >
              Analytics
            </button>
            <button
              className={`nav-item ${page === 'logs' ? 'active' : ''}`}
              onClick={() => navigate('logs')}
            >
              System Logs
            </button>

            <div className="nav-section-label">Workspace</div>
            <button
              className={`nav-item ${page === 'settings' ? 'active' : ''}`}
              onClick={() => navigate('settings')}
            >
              Settings &amp; API Keys
            </button>
          </nav>
        </div>

        <div className="sidebar-goal">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <img src="/pingu-mascot.jpg" alt="PINGU mascot" className="mascot-thumb" />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                <span>Delivery Rate</span>
                <span>{analytics?.delivery_success_rate_pct ?? 100}%</span>
              </div>
              <div className="goal-track">
                <div
                  className="goal-fill"
                  style={{
                    width: `${Math.min(100, analytics?.delivery_success_rate_pct ?? 100)}%`,
                    transition: 'width 0.35s ease',
                  }}
                />
              </div>
              <div style={{ opacity: 0.82, fontSize: '0.71rem' }}>
                {analytics?.delivered_count ?? 0} delivered · {analytics?.fallback_rescued_count ?? 0} rescued
              </div>
            </div>
          </div>
        </div>
      </aside>

      <div className="main-area">
        <div className="ambient-bg" aria-hidden="true">
          <img src="/pingu-sky-bg.jpg" alt="" className="ambient-bg-img" />
        </div>
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="mobile-menu-btn"
              onClick={() => setMobileNavOpen((v) => !v)}
              aria-label="Toggle navigation"
              aria-expanded={mobileNavOpen}
            >
              ☰
            </button>
            <div>
              <div className="breadcrumbs">
                PINGU / {meta.group} / {meta.title}
              </div>
              <h2 className="page-title">{meta.title}</h2>
            </div>
          </div>

          <div className="topbar-actions">
            {tenant && (
              <span className="tenant-pill">
                <span className="tenant-avatar">{tenant.name.slice(0, 1).toUpperCase()}</span>
                {tenant.name}
              </span>
            )}
            <button className="btn btn-sm btn-ghost" onClick={() => void refreshAll()}>
              Refresh
            </button>
            <button
              className="btn btn-sm btn-ghost"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            >
              {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
            </button>
            <button className="btn btn-sm" onClick={() => navigate('notifications')}>
              + New Notification
            </button>
          </div>
        </header>

        <main className="content">
          {errorMsg && <ErrorBanner message={errorMsg} onRetry={() => void refreshAll()} />}
          {loading && !analytics ? (
            <LoadingSkeleton />
          ) : (
            <div key={page} className="page-enter">
              {page !== 'dashboard' && (
                <SectionStoryBanner
                  title={meta.storyTitle}
                  subtitle={meta.storySub}
                  badgeText={`${analytics?.delivery_success_rate_pct ?? 100}% Delivery Rate`}
                  variant={meta.variant}
                />
              )}
              {page === 'dashboard' && (
                <DashboardOverview
                  analytics={analytics}
                  providers={providers}
                  policies={policies}
                  jobs={jobs}
                  logs={logs}
                  onSelectJob={(id) => void openJobDetails(id)}
                  onNavigate={(p) => navigate(p)}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
              {page === 'notifications' && (
                <NotificationsPage
                  jobs={jobs}
                  policies={policies}
                  templates={templates}
                  defaultTimezone={defaultTimezone}
                  onSelectJob={(id) => void openJobDetails(id)}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
              {page === 'details' && (
                <NotificationDetailsPage
                  job={selectedJob}
                  policies={policies}
                  onBack={() => navigate('notifications')}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
              {page === 'scheduling' && (
                <SchedulingPage
                  jobs={jobs}
                  schedules={schedules}
                  policies={policies}
                  templates={templates}
                  defaultTimezone={defaultTimezone}
                  onSelectJob={(id) => void openJobDetails(id)}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
              {page === 'simulator' && (
                <SimulatorPage
                  policies={policies}
                  providers={providers}
                  simulatorRuns={simulatorRuns}
                  onSelectJob={(id) => void openJobDetails(id)}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
              {page === 'policies' && (
                <PoliciesPage policies={policies} onRefresh={refreshAll} notify={notify} />
              )}
              {page === 'providers' && (
                <ProvidersPage providers={providers} onRefresh={refreshAll} notify={notify} />
              )}
              {page === 'templates' && (
                <TemplatesPage templates={templates} onRefresh={refreshAll} notify={notify} />
              )}
              {page === 'analytics' && <AnalyticsPage analytics={analytics} />}
              {page === 'logs' && (
                <LogsPage logs={logs} onSelectJob={(id) => void openJobDetails(id)} />
              )}
              {page === 'settings' && (
                <SettingsPage
                  tenant={tenant}
                  apiKeys={apiKeys}
                  webhookDeliveries={webhookDeliveries}
                  onSignOut={handleSignOut}
                  theme={theme}
                  onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
                  defaultTimezone={defaultTimezone}
                  onChangeTimezone={(tz) => {
                    setDefaultTimezone(tz);
                    try {
                      window.localStorage.setItem('pingu_tz', tz);
                    } catch {
                      // ignore
                    }
                  }}
                  onRefresh={refreshAll}
                  notify={notify}
                />
              )}
            </div>
          )}
        </main>
      </div>

      <ToastStack
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}
