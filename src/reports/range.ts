import { DAY_MS, dayCount, formatDay, parseDay } from "../../shared/day";
import { ServiceError } from "../links/service";

/**
 * The date range of a report (docs/plan-phase-2.md, section 3). Days are UTC days (Q62).
 * `from` and `to` are `YYYY-MM-DD`, both included. Without them, the range is the last 30
 * days, today included. At most 366 days.
 */

export const DEFAULT_RANGE_DAYS = 30;
export const MAX_RANGE_DAYS = 366;

/** Days in the series of the links list. */
export const LIST_SERIES_DAYS = 14;

export interface DayRange {
  /** The first day (shared/day.ts). */
  from: number;
  /** The last day, included. */
  to: number;
}

/** The days of a range. */
export function rangeDays(r: DayRange): number {
  return dayCount(r.from, r.to);
}

function badRange(message: string, field: string): ServiceError {
  return new ServiceError(400, "invalid_range", message, field);
}

function dayParam(value: string | undefined, field: string): number | null {
  if (value === undefined || value.trim() === "") return null;
  const day = parseDay(value.trim());
  if (day === null) throw badRange(`${field} is a date in the form YYYY-MM-DD.`, field);
  return day;
}

/**
 * The range of `from` and `to`. Without `to`, it ends today. Without `from`, it has 30
 * days. Throws a ServiceError (400) for a date that is not valid, a `to` before `from`, or
 * more than 366 days.
 */
export function parseRange(
  query: { from?: string | undefined; to?: string | undefined },
  today: number,
): DayRange {
  const from = dayParam(query.from, "from");
  const toDay = dayParam(query.to, "to");
  const to = toDay ?? (from !== null ? Math.max(from, today) : today);
  const start = from ?? to - (DEFAULT_RANGE_DAYS - 1);
  if (to < start) throw badRange("to is before from.", "to");
  if (dayCount(start, to) > MAX_RANGE_DAYS) {
    throw badRange(`A range has at most ${MAX_RANGE_DAYS} days.`, "from");
  }
  return { from: start, to };
}

/** The period of the same length that ends the day before `r.from`. */
export function previousRange(r: DayRange): DayRange {
  const n = rangeDays(r);
  return { from: r.from - n, to: r.from - 1 };
}

/** `bots=1` (or `true`) adds bot clicks to the click numbers. Any other value does not. */
export function parseBots(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

/** The range as text, for a response. */
export function rangeView(r: DayRange): { from: string; to: string; days: number } {
  return { from: formatDay(r.from), to: formatDay(r.to), days: rangeDays(r) };
}

export const HOUR_MS = 3_600_000;

/** The 24 hours of `range=24h`: from the start of the hour 23 hours ago to the end of this hour. */
export interface HourRange {
  /** The first millisecond of the first hour. */
  start: number;
  /** The first millisecond after the last hour. */
  end: number;
}

export const HOURS_IN_RANGE = 24;

export function last24Hours(now: number): HourRange {
  const end = Math.floor(now / HOUR_MS) * HOUR_MS + HOUR_MS;
  return { start: end - HOURS_IN_RANGE * HOUR_MS, end };
}

/** The 24 hours before `r`. */
export function previousHours(r: HourRange): HourRange {
  return { start: r.start - HOURS_IN_RANGE * HOUR_MS, end: r.start };
}

/** The UTC days that an hour range touches, oldest first. */
export function daysOfHours(r: HourRange): number[] {
  const first = Math.floor(r.start / DAY_MS);
  const last = Math.floor((r.end - 1) / DAY_MS);
  const out: number[] = [];
  for (let d = first; d <= last; d++) out.push(d);
  return out;
}
