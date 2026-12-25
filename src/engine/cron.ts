/**
 * Lightweight 5-field cron evaluator (minute hour day-of-month month day-of-week).
 * Supports wildcards (*), step intervals, single values, ranges (a-b), and comma lists.
 */

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const parts = field.split(',');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Invalid empty cron segment in "${field}"`);
    }

    const [rangePart, stepStr] = trimmed.split('/');
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepStr}" in "${field}"`);
    }

    let start = min;
    let end = max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [aStr, bStr] = rangePart.split('-');
        start = Number(aStr);
        end = Number(bStr);
      } else {
        start = Number(rangePart);
        end = stepStr !== undefined ? max : start;
      }
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Cron field "${field}" out of bounds [${min}, ${max}]`);
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got ${parts.length}: "${expr}"`);
  }
  return {
    minutes: parseCronField(parts[0], 0, 59),
    hours: parseCronField(parts[1], 0, 23),
    daysOfMonth: parseCronField(parts[2], 1, 31),
    months: parseCronField(parts[3], 1, 12),
    daysOfWeek: parseCronField(parts[4], 0, 6),
  };
}

function getZonedParts(date: Date, timeZone: string): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
} {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    weekday: 'short',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }

  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };

  const hourRaw = Number(map['hour']);
  return {
    minute: Number(map['minute']),
    hour: hourRaw === 24 ? 0 : hourRaw,
    day: Number(map['day']),
    month: Number(map['month']),
    weekday: weekdayMap[map['weekday']] ?? date.getUTCDay(),
  };
}

export function getLocalHour(date: Date, timeZone: string = 'UTC'): number {
  try {
    return getZonedParts(date, timeZone).hour;
  } catch {
    return date.getUTCHours();
  }
}

export function computeNextRunAfter(
  cronExpr: string,
  fromDate: Date = new Date(),
  timeZone: string = 'UTC'
): Date {
  const parsed = parseCronExpression(cronExpr);
  // Start searching from the next whole minute
  const candidate = new Date(fromDate.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  // Search up to 366 days of minutes
  const maxIterations = 366 * 24 * 60;
  for (let i = 0; i < maxIterations; i++) {
    const z = getZonedParts(candidate, timeZone);
    if (
      parsed.minutes.has(z.minute) &&
      parsed.hours.has(z.hour) &&
      parsed.daysOfMonth.has(z.day) &&
      parsed.months.has(z.month) &&
      parsed.daysOfWeek.has(z.weekday)
    ) {
      return candidate;
    }
    candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
  }

  throw new Error(`No matching cron run found within 366 days for "${cronExpr}"`);
}
