/**
 * Minimal, strictly-validated 5-field cron parser + next-occurrence
 * calculator in an IANA time zone (Phase 6). No external dependency:
 * the grammar is small and fully unit-tested, including DST.
 *
 * Grammar per field: `*`, `*\/n`, `a`, `a-b`, `a-b/n`, comma lists of
 * those; month/day names (JAN..DEC, SUN..SAT) are accepted. Day-of-week
 * 0 and 7 both mean Sunday. Standard cron DOM/DOW rule: when both are
 * restricted, a day matches if EITHER matches.
 *
 * DST semantics (documented): a wall-clock time that does not exist
 * (spring-forward gap) is skipped; an ambiguous wall-clock time
 * (fall-back fold) fires at its FIRST occurrence only, so a daily job
 * never runs twice for one scheduled wall time.
 */

export class CronError extends Error {
  constructor(message: string) { super(message); this.name = 'CronError'; }
}

export interface CronSchedule {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domRestricted: boolean;
  dowRestricted: boolean;
}

const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};
const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

function parseField(
  raw: string, min: number, max: number, label: string,
  names?: Record<string, number>,
): Set<number> {
  const values = new Set<number>();
  const resolve = (token: string): number => {
    const named = names?.[token.toUpperCase()];
    if (named !== undefined) return named;
    if (!/^\d+$/.test(token)) throw new CronError(`Invalid ${label} value "${token}"`);
    return Number(token);
  };
  for (const part of raw.split(',')) {
    if (!part) throw new CronError(`Empty item in ${label} field`);
    const [rangePart, stepPart, ...extra] = part.split('/');
    if (extra.length > 0) throw new CronError(`Invalid ${label} item "${part}"`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
        throw new CronError(`Invalid step in ${label} item "${part}"`);
      }
      step = Number(stepPart);
    }
    let lo: number; let hi: number;
    if (rangePart === '*') { lo = min; hi = max; }
    else if (rangePart!.includes('-')) {
      const [a, b, ...rest] = rangePart!.split('-');
      if (rest.length > 0 || !a || !b) throw new CronError(`Invalid range in ${label} item "${part}"`);
      lo = resolve(a); hi = resolve(b);
    } else {
      lo = resolve(rangePart!);
      hi = stepPart !== undefined ? max : lo;
    }
    if (lo < min || hi > max || lo > hi) {
      throw new CronError(`${label} range ${lo}-${hi} is outside ${min}-${max}`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  if (values.size === 0) throw new CronError(`${label} field selects nothing`);
  return values;
}

export function parseCron(expression: string): CronSchedule {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CronError('Cron expression must have exactly 5 fields: minute hour day-of-month month day-of-week');
  }
  const [minute, hour, dom, month, dow] = fields as [string, string, string, string, string];
  const daysOfWeek = parseField(dow, 0, 7, 'day-of-week', DOW_NAMES);
  if (daysOfWeek.has(7)) { daysOfWeek.delete(7); daysOfWeek.add(0); }
  return {
    minutes: parseField(minute, 0, 59, 'minute'),
    hours: parseField(hour, 0, 23, 'hour'),
    daysOfMonth: parseField(dom, 1, 31, 'day-of-month'),
    months: parseField(month, 1, 12, 'month', MONTH_NAMES),
    daysOfWeek,
    domRestricted: dom !== '*',
    dowRestricted: dow !== '*',
  };
}

export function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new CronError(`"${timeZone}" is not a valid IANA time zone`);
  }
}

interface WallTime { year: number; month: number; day: number; hour: number; minute: number }

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

function wallOf(instant: Date, timeZone: string): WallTime & { second: number } {
  const parts = formatter(timeZone).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'), month: get('month'), day: get('day'),
    hour: get('hour') % 24, minute: get('minute'), second: get('second'),
  };
}

/** UTC offset (ms) of the zone at an instant: wallAsUtc - instant. */
function offsetAt(instantMs: number, timeZone: string): number {
  const w = wallOf(new Date(instantMs), timeZone);
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return wallAsUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * Convert a wall-clock minute to its UTC instant. Returns null when the
 * wall time does not exist (DST gap). Ambiguous times resolve to the
 * first occurrence.
 */
function wallToUtc(wall: WallTime, timeZone: string): number | null {
  const wallAsUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const candidates = new Set<number>();
  // Probe widely on both sides: for large positive offsets (e.g. Sydney
  // +11) the pre-fold offset only appears many hours before wallAsUtc,
  // and narrow probes would miss the first fold occurrence entirely.
  for (let h = -18; h <= 18; h += 3) {
    const probe = wallAsUtc + h * 3600_000;
    const candidate = wallAsUtc - offsetAt(probe, timeZone);
    const back = wallOf(new Date(candidate), timeZone);
    if (back.year === wall.year && back.month === wall.month && back.day === wall.day
      && back.hour === wall.hour && back.minute === wall.minute) {
      candidates.add(candidate);
    }
  }
  if (candidates.size === 0) return null;
  return Math.min(...candidates);
}

function dayMatches(schedule: CronSchedule, wall: WallTime, dayOfWeek: number): boolean {
  const domMatch = schedule.daysOfMonth.has(wall.day);
  const dowMatch = schedule.daysOfWeek.has(dayOfWeek);
  if (schedule.domRestricted && schedule.dowRestricted) return domMatch || dowMatch;
  return domMatch && dowMatch;
}

/**
 * Next fire instant strictly after `after`. Iterates wall-clock minutes
 * (cheap arithmetic, no Intl per step) up to ~4 years so Feb-29
 * schedules resolve; only matching candidates pay the Intl conversion.
 */
export function nextCronOccurrence(
  schedule: CronSchedule, timeZone: string, after: Date,
): Date {
  assertValidTimeZone(timeZone);
  const startWall = wallOf(after, timeZone);
  // Naive wall clock carried in a UTC Date for arithmetic only.
  let cursor = Date.UTC(startWall.year, startWall.month - 1, startWall.day,
    startWall.hour, startWall.minute) + 60_000;
  const limit = cursor + 4 * 366 * 24 * 3600_000;
  while (cursor <= limit) {
    const d = new Date(cursor);
    const wall: WallTime = {
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    };
    if (schedule.months.has(wall.month)
      && dayMatches(schedule, wall, d.getUTCDay())
      && schedule.hours.has(wall.hour)
      && schedule.minutes.has(wall.minute)) {
      const instant = wallToUtc(wall, timeZone);
      if (instant !== null && instant > after.getTime()) return new Date(instant);
      // DST gap (null) or the fold's first occurrence already passed:
      // keep scanning; the next wall minute is a different schedule slot.
    }
    // Fast-forward whole days/months that cannot match.
    if (!schedule.months.has(wall.month)) {
      cursor = Date.UTC(wall.year, wall.month, 1); // first of next month
    } else if (!dayMatches(schedule, wall, d.getUTCDay())) {
      cursor = Date.UTC(wall.year, wall.month - 1, wall.day + 1);
    } else if (!schedule.hours.has(wall.hour)) {
      cursor = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour + 1);
    } else {
      cursor += 60_000;
    }
  }
  throw new CronError('Cron expression has no occurrence within 4 years');
}
