export interface ToastItem {
  id: string;
  type: 'info' | 'success' | 'error';
  message: string;
}

export function PinguLogo() {
  return (
    <svg width="26" height="26" viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <rect width="28" height="28" rx="7" fill="rgba(255,255,255,0.22)" />
      <path d="M8 9.5L14 14.2L20 9.5" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="7" y="8.5" width="14" height="11" rx="2.5" stroke="#ffffff" strokeWidth="1.8" />
    </svg>
  );
}

export function SectionStoryBanner({
  title,
  subtitle,
  badgeText,
  variant = 'shore',
}: {
  title: string;
  subtitle: string;
  badgeText?: string;
  variant?: 'shore' | 'desk';
}) {
  return (
    <section className="section-story-banner">
      <img
        src="/pingu-banner.jpg"
        alt=""
        aria-hidden="true"
        className="section-story-bg"
        style={{ objectPosition: variant === 'shore' ? 'center 62%' : 'left 45%' }}
      />
      <div className="section-story-content">
        <img src="/pingu-mascot.jpg" alt="PINGU" className="section-story-avatar" />
        <div>
          <h3 style={{ margin: 0, fontSize: '1.06rem', fontWeight: 700 }}>{title}</h3>
          <div className="kpi-sub" style={{ marginTop: 2 }}>
            {subtitle}
          </div>
        </div>
      </div>
      {badgeText && (
        <div className="section-story-meta">
          <span className="live-dot" />
          <span className="badge badge-blue">{badgeText}</span>
        </div>
      )}
    </section>
  );
}

export function CircularProgressRing({
  percent,
  color = 'var(--accent)',
  size = 56,
  label,
}: {
  percent: number;
  color?: string;
  size?: number;
  label?: string;
}) {
  const clamped = Math.max(0, Math.min(100, percent));
  const stroke = 6;
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (clamped / 100) * circumference;

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }}>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke="var(--border)"
        strokeWidth={stroke}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        fill="none"
        stroke={color}
        strokeWidth={stroke}
        strokeDasharray={circumference}
        strokeDashoffset={offset}
        strokeLinecap="round"
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
      <text
        x="50%"
        y="52%"
        textAnchor="middle"
        dominantBaseline="middle"
        fontSize="11"
        fontWeight="700"
        fill="var(--text)"
      >
        {label ?? `${Math.round(clamped)}%`}
      </text>
    </svg>
  );
}

export function DonutChart({
  segments,
  centerLabel,
  centerValue,
}: {
  segments: Array<{ label: string; value: number; color: string }>;
  centerLabel: string;
  centerValue: string | number;
}) {
  const total = segments.reduce((acc, s) => acc + s.value, 0);
  const size = 132;
  const stroke = 16;
  const radius = (size - stroke) / 2;
  const circ = 2 * Math.PI * radius;

  let cumulative = 0;

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 18, flexWrap: 'wrap' }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} style={{ flexShrink: 0 }}>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--border)"
          strokeWidth={stroke}
        />
        {total > 0 &&
          segments.map((seg) => {
            const frac = seg.value / total;
            const dash = frac * circ;
            const gap = circ - dash;
            const rotateDeg = cumulative * 360 - 90;
            cumulative += frac;
            return (
              <circle
                key={seg.label}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={seg.color}
                strokeWidth={stroke}
                strokeDasharray={`${dash} ${gap}`}
                transform={`rotate(${rotateDeg} ${size / 2} ${size / 2})`}
              />
            );
          })}
        <text
          x="50%"
          y="46%"
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize="16"
          fontWeight="700"
          fill="var(--text)"
        >
          {centerValue}
        </text>
        <text
          x="50%"
          y="62%"
          textAnchor="middle"
          dominantBaseline="middle"
          fontSize="10"
          fill="var(--muted)"
        >
          {centerLabel}
        </text>
      </svg>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minWidth: 120 }}>
        {segments.map((seg) => (
          <div
            key={seg.label}
            style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.82rem' }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 999,
                  background: seg.color,
                  display: 'inline-block',
                }}
              />
              {seg.label}
            </span>
            <strong>{seg.value}</strong>
          </div>
        ))}
      </div>
    </div>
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

export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: ToastItem[];
  onDismiss?: (id: string) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast ${t.type}`}
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}
        >
          <span>{t.message}</span>
          {onDismiss && (
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="Dismiss notification"
              style={{
                background: 'transparent',
                border: 'none',
                color: 'var(--muted)',
                cursor: 'pointer',
                padding: 2,
                fontSize: '0.9rem',
              }}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function LoadingSkeleton() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} aria-busy="true">
      <div className="skeleton-box" style={{ height: 140 }} />
      <div className="kpi-grid">
        <div className="skeleton-box" />
        <div className="skeleton-box" />
        <div className="skeleton-box" />
        <div className="skeleton-box" />
      </div>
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
