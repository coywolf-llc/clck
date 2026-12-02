/**
 * UTC days. A day is the number of whole days since 1970-01-01 UTC:
 * `ts / 86400000`, rounded down. Reports, the daily job, and the importers use the same
 * numbers, so one day means the same thing everywhere.
 */

export const DAY_MS = 86_400_000;

/** The day of a time in milliseconds. */
export function dayOf(ts: number): number {
  return Math.floor(ts / DAY_MS);
}

/** The first millisecond of a day. */
export function dayStart(day: number): number {
  return day * DAY_MS;
}

/** A day as `YYYY-MM-DD` (UTC). */
export function formatDay(day: number): string {
  if (!Number.isSafeInteger(day)) throw new RangeError("A day is a whole number.");
  return new Date(dayStart(day)).toISOString().slice(0, 10);
}

/** A `YYYY-MM-DD` date (UTC) as a day, or null when the text is not a real date in that form. */
export function parseDay(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (!Number.isFinite(ms)) return null;
  const day = dayOf(ms);
  // Date.UTC moves 2026-02-30 to March and reads years below 100 as 19xx. Both fail here.
  return formatDay(day) === text ? day : null;
}

/** The number of days from `from` to `to`, both included. 0 when `to` is before `from`. */
export function dayCount(from: number, to: number): number {
  return Math.max(0, to - from + 1);
}

/** Every day from `from` to `to`, both included, oldest first. */
export function eachDay(from: number, to: number): number[] {
  const out: number[] = [];
  for (let day = from; day <= to; day++) out.push(day);
  return out;
}
