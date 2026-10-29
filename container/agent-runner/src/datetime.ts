/**
 * Date helpers shared by the scheduled-task date stamp and the get_datetime
 * MCP tool, so both always agree on the date, weekday and ISO week.
 */

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface DateInfo {
  date: string; // YYYY-MM-DD
  weekday: string;
  isoWeek: string; // YYYY-W##
  dayOfMonth: number;
}

export interface NowInfo extends DateInfo {
  time: string; // HH:MM, 24h
  timezone: string;
}

export function resolveTimezone(): string {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** Describe a calendar date given as YYYY-MM-DD. Returns null if it is not a real date. */
export function describeDate(date: string): DateInfo | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const dt = new Date(Date.UTC(year, month - 1, day));
  // Reject dates that roll over, e.g. 2026-02-30
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }

  // ISO 8601 week: the week belongs to the year of its Thursday
  const thursday = new Date(dt);
  thursday.setUTCDate(dt.getUTCDate() + 4 - (dt.getUTCDay() || 7));
  const isoYear = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday.getTime() - Date.UTC(isoYear, 0, 1)) / 86400000 + 1) / 7);

  return {
    date,
    weekday: WEEKDAYS[dt.getUTCDay()],
    isoWeek: `${isoYear}-W${String(week).padStart(2, '0')}`,
    dayOfMonth: day,
  };
}

/** The current local date and time in the given timezone. */
export function getNow(timezone: string = resolveTimezone(), at: Date = new Date()): NowInfo {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  const info = describeDate(`${parts.year}-${parts.month}-${parts.day}`)!;
  return { ...info, time: `${parts.hour}:${parts.minute}`, timezone };
}

/** One-line stamp prepended to scheduled task prompts. */
export function formatDateStamp(now: NowInfo = getNow()): string {
  return `[Now: ${now.weekday}, ${now.date}, ${now.time} (${now.timezone}) · ISO week ${now.isoWeek}]`;
}
