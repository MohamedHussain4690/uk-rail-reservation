/**
 * Shared UK rail clock helpers (`Europe/London`).
 *
 * Keeps booking validation, catering date checks, and demo seeding aligned
 * to the same operating timezone regardless of where the server runs.
 */

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOCK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Current YYYY-MM-DD in UK rail operating time (Europe/London). */
export function ukTodayIso(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Current HH:MM (24-hour) in UK rail operating time (Europe/London). */
export function ukNowTime(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
    .format(now)
    .replace(/^24:/, '00:');
}

/** Add `days` calendar days to a YYYY-MM-DD date string in UTC calendar math. */
export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** True when `dateStr` is a real calendar date in YYYY-MM-DD format. */
export function isValidIsoDate(dateStr: string): boolean {
  if (!ISO_DATE_RE.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

/** True when `timeStr` is a valid 24-hour HH:MM clock time. */
export function isValidClockTime(timeStr: string): boolean {
  return CLOCK_TIME_RE.test(timeStr);
}

/** True when a departure date/time is strictly in the past relative to UK time. */
export function isDepartureInPast(date: string, time: string, now: Date = new Date()): boolean {
  const today = ukTodayIso(now);
  if (date < today) return true;
  if (date > today) return false;
  return time < ukNowTime(now);
}
