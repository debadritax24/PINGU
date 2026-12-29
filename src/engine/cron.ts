/**
 * Lightweight 5-field cron evaluator (minute hour day-of-month month day-of-week).
 * Supports wildcards (*), step intervals, single values, ranges (a-b), comma lists,
 * Sunday as 0 or 7, and standard Vixie DOM || DOW semantics.
 */

const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hour12: false,
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function parseStrictNonNegativeInt(raw: string, field: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid numeric value "${raw}" in cron field "${field}"`);
  }
  return Number(raw);
}

function parseCronField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const parts = field.split(',');

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw new Error(`Invalid empty cron segment in "${field}"`);
    }

    const slashParts = trimmed.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax in "${trimmed}"`);
    }

    const rangePart = slashParts[0]?.trim() ?? '';
    if (!rangePart) {
      throw new Error(`Invalid empty range in cron field "${field}"`);
    }

    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1]?.trim() ?? '';
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid cron step "${stepStr}" in "${field}"`);
      }
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`Invalid cron step "${stepStr}" in "${field}"`);
      }
    }

    let start = min;
    let end = max;

    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const dashParts = rangePart.split('-');
        if (dashParts.length !== 2) {
          throw new Error(`Invalid cron range "${rangePart}" in "${field}"`);
        }
        start = parseStrictNonNegativeInt(dashParts[0]?.trim() ?? '', field);
        end = parseStrictNonNegativeInt(dashParts[1]?.trim() ?? '', field);
      } else {
        start = parseStrictNonNegativeInt(rangePart, field);
        end = slashParts.length === 2 ? max : start;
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
  domWildcard: boolean;
  dowWildcard: boolean;
}

export function parseCronExpression(expr: string): ParsedCron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got ${parts.length}: "${expr}"`);
  }

  const [minStr, hourStr, domStr, monthStr, dowStr] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  const rawDow = parseCronField(dowStr, 0, 7);
  const daysOfWeek = new Set<number>();
  for (const d of rawDow) {
    daysOfWeek.add(d === 7 ? 0 : d);
  }

  const parsed: ParsedCron = {
    minutes: parseCronField(minStr, 0, 59),
    hours: parseCronField(hourStr, 0, 23),
    daysOfMonth: parseCronField(domStr, 1, 31),
    months: parseCronField(monthStr, 1, 12),
    daysOfWeek,
    domWildcard: domStr.trim() === '*',
    dowWildcard: dowStr.trim() === '*',
  };

  if (parsed.dowWildcard) {
    let feasible = false;
    for (const month of parsed.months) {
      const maxDay = MAX_DAYS_IN_MONTH[month - 1] ?? 31;
      for (const dom of parsed.daysOfMonth) {
        if (dom <= maxDay) {
          feasible = true;
          break;
        }
      }
      if (feasible) break;
    }
    if (!feasible) {
      throw new Error(`Impossible cron calendar date in "${expr}"`);
    }
  }

  return parsed;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timeZone: string): {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
} {
  const parts = getFormatter(timeZone).formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    map[p.type] = p.value;
  }

  const hourRaw = Number(map['hour']);
  return {
    minute: Number(map['minute']),
    hour: hourRaw === 24 ? 0 : hourRaw,
    day: Number(map['day']),
    month: Number(map['month']),
    weekday: WEEKDAY_MAP[map['weekday'] ?? ''] ?? date.getUTCDay(),
  };
}

export function getLocalHour(date: Date, timeZone: string = 'UTC'): number {
  try {
    return getZonedParts(date, timeZone).hour;
  } catch {
    return date.getUTCHours();
  }
}

function cronDayMatches(parsed: ParsedCron, day: number, weekday: number): boolean {
  const domMatch = parsed.daysOfMonth.has(day);
  const dowMatch = parsed.daysOfWeek.has(weekday);
  if (parsed.domWildcard || parsed.dowWildcard) {
    return domMatch && dowMatch;
  }
  return domMatch || dowMatch;
}

export function computeNextRunAfter(
  cronExpr: string,
  fromDate: Date = new Date(),
  timeZone: string = 'UTC'
): Date {
  const parsed = parseCronExpression(cronExpr);
  // Validate timezone eagerly
  getFormatter(timeZone);

  const candidate = new Date(fromDate.getTime());
  candidate.setUTCSeconds(0, 0);
  candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);

  const limitMs = candidate.getTime() + 366 * 24 * 60 * 60_000;

  while (candidate.getTime() <= limitMs) {
    const z = getZonedParts(candidate, timeZone);

    if (!parsed.months.has(z.month) || !cronDayMatches(parsed, z.day, z.weekday)) {
      if (z.hour < 21) {
        candidate.setUTCMinutes(candidate.getUTCMinutes() + (21 - z.hour) * 60);
      } else {
        const stepMin = Math.max(1, Math.min(30, 60 - z.minute));
        candidate.setUTCMinutes(candidate.getUTCMinutes() + stepMin);
      }
      continue;
    }

    if (!parsed.hours.has(z.hour)) {
      const stepMin = Math.max(1, Math.min(30, 60 - z.minute));
      candidate.setUTCMinutes(candidate.getUTCMinutes() + stepMin);
      continue;
    }

    if (!parsed.minutes.has(z.minute)) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
      continue;
    }

    return candidate;
  }

  throw new Error(`No matching cron run found within 366 days for "${cronExpr}"`);
}

export function computeNextQuietHoursEnd(
  fromDate: Date = new Date(),
  timeZone: string = 'UTC'
): Date {
  let tz = timeZone;
  try {
    getFormatter(tz);
  } catch {
    tz = 'UTC';
  }

  const candidate = new Date(fromDate.getTime());
  candidate.setUTCSeconds(0, 0);

  const limitMs = candidate.getTime() + 25 * 60 * 60_000;
  while (candidate.getTime() <= limitMs) {
    const z = getZonedParts(candidate, tz);
    if (z.hour >= 8 && z.hour < 21) {
      return candidate;
    }
    if (z.hour !== 7) {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 30);
    } else {
      candidate.setUTCMinutes(candidate.getUTCMinutes() + 1);
    }
  }

  return new Date(fromDate.getTime() + 8 * 3600_000);
}
