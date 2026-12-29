/**
 * Format a calendar day as YYYY-MM-DD in the traveller's own timezone.
 */
export function toLocalIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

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

/** Current UK clock string with accurate GMT / BST timezone abbreviation. */
export function formatUkClockWithZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZoneName: 'short',
  })
    .format(now)
    .replace(/^24:/, '00:')
    .replace(/\bGMT\+0\b/, 'GMT')
    .replace(/\bGMT\+1\b/, 'BST');
}

/** Number of days from a YYYY-MM-DD date until the next upcoming Saturday. */
export function daysUntilNextWeekend(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun .. 6=Sat
  const daysToSat = (6 - weekday + 7) % 7;
  return daysToSat === 0 ? 7 : daysToSat;
}

/** Add `days` calendar days to a YYYY-MM-DD date string. */
export function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const year = dt.getUTCFullYear();
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const day = String(dt.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Default journey date and time: the next upcoming 15-minute slot in UK time
 * (05:00–23:45), rolling to tomorrow 08:30 if late at night.
 */
export function defaultUkDeparture(now: Date = new Date()): {
  date: string;
  hour: number;
  minute: number;
} {
  const today = ukTodayIso(now);
  const [h, m] = ukNowTime(now).split(':').map(Number);
  const totalMins = h * 60 + m;
  const nextSlot = Math.ceil((totalMins + 15) / 15) * 15;

  if (nextSlot < 5 * 60) {
    return { date: today, hour: 8, minute: 30 };
  }
  if (nextSlot > 23 * 60 + 45) {
    return { date: addDaysIso(today, 1), hour: 8, minute: 30 };
  }
  return {
    date: today,
    hour: Math.floor(nextSlot / 60),
    minute: nextSlot % 60,
  };
}

/** True when a railcard has a type, a non-blank number, and a future expiry. */
export function isRailcardValid(
  railcard: { type?: string; number?: string; expiresAt?: string | null } | undefined,
  now: Date = new Date()
): boolean {
  if (!railcard || !railcard.type || railcard.type === 'None') return false;
  if (!railcard.number || !railcard.number.trim()) return false;
  if (!railcard.expiresAt) return false;
  const expiry = new Date(railcard.expiresAt);
  return !Number.isNaN(expiry.getTime()) && expiry.getTime() >= now.getTime();
}
