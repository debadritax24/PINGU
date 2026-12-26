export interface ToastItem {
  id: string;
  type: 'info' | 'success' | 'error';
  message: string;
}

export function PinguLogo() {
  return (
    <svg width="30" height="30" viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#1e3a8a" />
      <path
        d="M16 5C11.5 5 8.5 8.6 8.5 14.5C8.5 20.5 11.2 26 16 26C20.8 26 23.5 20.5 23.5 14.5C23.5 8.6 20.5 5 16 5Z"
        fill="#f8fafc"
      />
      <path
        d="M16 5C13 5 10.8 6.9 9.8 10.2C12 11.4 14 11.8 16 11.8C18 11.8 20 11.4 22.2 10.2C21.2 6.9 19 5 16 5Z"
        fill="#0f172a"
      />
      <circle cx="13.5" cy="9.2" r="1.1" fill="#3b82f6" />
      <circle cx="18.5" cy="9.2" r="1.1" fill="#3b82f6" />
      <path d="M14.5 11.2L16 13.4L17.5 11.2H14.5Z" fill="#f59e0b" />
    </svg>
  );
}

export function statusBadgeClass(status: string): string {
  switch (status) {
    case 'DELIVERED':
    case 'CLOSED':
    case 'ACTIVE':
    case 'REAL':
    case 'RECONCILED_DELIVERED':
      return 'badge badge-green';
    case 'SCHEDULED':
    case 'QUEUED':
    case 'DISPATCHING':
    case 'CREATED':
    case 'MOCK':
      return 'badge badge-blue';
    case 'RETRY_WAIT':
    case 'RETRY_SCHEDULED':
    case 'AWAITING_ACK':
    case 'HALF_OPEN':
    case 'PAUSED':
    case 'RECONCILIATION_REQUIRED':
    case 'FALLBACK_TRIGGERED':
      return 'badge badge-yellow';
    case 'FAILED':
    case 'EXPIRED':
    case 'TIMED_OUT':
    case 'OPEN':
    case 'DISABLED':
    case 'ATTEMPT_FAILED':
      return 'badge badge-red';
    case 'LATE_DELIVERED':
      return 'badge badge-purple';
    default:
      return 'badge badge-muted';
  }
}

export function StatusBadge({ status }: { status: string }) {
  return <span className={statusBadgeClass(status)}>{status}</span>;
}

export function EmptyState({ message }: { message: string }) {
  return <div className="empty-state">{message}</div>;
}

export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      className="card"
      style={{
        borderColor: 'rgba(239, 68, 68, 0.4)',
        background: 'rgba(239, 68, 68, 0.08)',
        marginBottom: 16,
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 12,
      }}
    >
      <span style={{ color: 'var(--red)', fontSize: '0.86rem' }}>{message}</span>
      {onRetry && (
        <button className="btn btn-sm btn-ghost" onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  );
}

export function ToastStack({ toasts }: { toasts: ToastItem[] }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.type}`}>
          {t.message}
        </div>
      ))}
    </div>
  );
}

export function SimpleBarChart({
  data,
  height = 140,
}: {
  data: Array<{ label: string; value: number; secondary?: number; color?: string }>;
  height?: number;
}) {
  if (data.length === 0) {
    return <EmptyState message="No recorded data points yet." />;
  }
  const maxVal = Math.max(1, ...data.map((d) => d.value));

  return (
    <div style={{ display: 'flex', alignItems: 'flex-end', gap: 10, height, paddingTop: 12 }}>
      {data.map((d) => {
        const pct = Math.max(4, Math.round((d.value / maxVal) * 100));
        return (
          <div
            key={d.label}
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              height: '100%',
              justifyContent: 'flex-end',
              gap: 6,
            }}
          >
            <span className="mono" style={{ fontSize: '0.73rem', color: 'var(--muted)' }}>
              {d.value}
            </span>
            <div
              title={`${d.label}: ${d.value}`}
              style={{
                width: '100%',
                maxWidth: 44,
                height: `${pct}%`,
                background: d.color ?? 'var(--accent)',
                borderRadius: '6px 6px 2px 2px',
                transition: 'height 0.2s ease',
              }}
            />
            <span
              style={{
                fontSize: '0.72rem',
                color: 'var(--muted)',
                textAlign: 'center',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                maxWidth: '100%',
              }}
            >
              {d.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
