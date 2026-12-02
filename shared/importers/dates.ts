import { type TimeZone, type WallTime, wallAsUtc } from "./timezone.ts";

/**
 * Dates and times of a CSV cell (docs/plan-phase-5.md, section 3, Q133 and Q135). No runtime
 * API but `Intl` (through shared/importers/timezone.ts), so the admin runs it in the browser's
 * Web Worker and the CLI in Node.js.
 *
 * - The generic CSV: ISO 8601. `2026-11-28`, `2026-11-28T10:00:00Z`,
 *   `2026-11-28T10:00:00+01:00`, `2026-11-28 10:00:00` (also with minutes only, and with
 *   fractions of a second, which are dropped). A value with no offset is read in the time zone
 *   of the settings; a day alone is 00:00 there. A time in the hour that the clock skips or
 *   repeats is read as Temporal does by default, and is marked `atClockChange`.
 * - Bitly: a day with no time and no time zone. `M/D/YYYY`, `MM/DD/YYYY`, or `YYYY-MM-DD`,
 *   at 12:00 UTC of the day. A value whose first number is over 12 shows that the file is
 *   day first; one whose second number is over 12 shows month first. A file with both stops
 *   the dry run (`DayOrderScan`). When nothing decides, the setting does.
 * - A value that is empty, cannot be read, is not a real day (`2026-02-30`), is before 1970,
 *   or is after tomorrow, is null: the importer counts it, a new link gets the start time of
 *   its run, and a matched link keeps its date. The clock of the dry run is used only for
 *   "after tomorrow". It is never stored.
 * - The value is trimmed: the column mapping trims what it reads (the CSV reader does not).
 */

const DAY_MS = 86_400_000;

/** A time that CLCK stores: from 1970 to one day after `now`, as the write step allows. */
function inRange(ms: number, now: number): boolean {
  return Number.isFinite(ms) && ms >= 0 && ms <= now + DAY_MS;
}

/** The wall time, when it is a real time of the calendar. */
function realWall(w: WallTime): WallTime | null {
  if (w.year < 1000 || w.month < 1 || w.month > 12 || w.day < 1 || w.day > 31) return null;
  if (w.hour > 23 || w.minute > 59 || w.second > 59) return null;
  const d = new Date(wallAsUtc(w));
  if (d.getUTCMonth() + 1 !== w.month || d.getUTCDate() !== w.day) return null;
  return w;
}

/** A time of a cell, read. */
export interface CellTime {
  /** UTC milliseconds. */
  ms: number;
  /** The wall time was in the hour that the clock of the zone skips or repeats. */
  atClockChange: boolean;
}

const ISO =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/i;

/**
 * An ISO 8601 date or time of the generic CSV, or null. `zone` reads a value with no offset.
 */
export function readIsoTime(text: string, zone: TimeZone, now: number): CellTime | null {
  const m = ISO.exec(text.trim());
  if (!m) return null;
  const wall = realWall({
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: m[4] === undefined ? 0 : Number(m[4]),
    minute: m[5] === undefined ? 0 : Number(m[5]),
    second: m[6] === undefined ? 0 : Number(m[6]),
  });
  if (!wall) return null;
  // An offset needs a time: `2026-11-28Z` is not read.
  const offset = m[7];
  let result: CellTime;
  if (offset === undefined) {
    const r = zone.toUtc(wall);
    result = { ms: r.ms, atClockChange: r.ambiguous || r.skipped };
  } else if (offset.toUpperCase() === "Z") {
    result = { ms: wallAsUtc(wall), atClockChange: false };
  } else {
    const sign = offset.startsWith("-") ? -1 : 1;
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4, 6));
    if (hours > 23 || minutes > 59) return null;
    result = {
      ms: wallAsUtc(wall) - sign * (hours * 60 + minutes) * 60_000,
      atClockChange: false,
    };
  }
  return inRange(result.ms, now) ? result : null;
}

/** The order of a Bitly day with slashes: month first (`mdy`) or day first (`dmy`). */
export type DayOrder = "mdy" | "dmy";

const SLASH_DAY = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A day with slashes: its two numbers in the order of the file, and the year. */
export function slashDay(text: string): { first: number; second: number; year: number } | null {
  const m = SLASH_DAY.exec(text.trim());
  return m ? { first: Number(m[1]), second: Number(m[2]), year: Number(m[3]) } : null;
}

/**
 * A Bitly day at 12:00 UTC, or null. `order` reads a day with slashes; `YYYY-MM-DD` is the
 * same in both.
 */
export function readBitlyDay(text: string, order: DayOrder, now: number): number | null {
  const value = text.trim();
  let wall: WallTime | null = null;
  const iso = ISO_DAY.exec(value);
  if (iso) {
    wall = realWall({
      year: Number(iso[1]),
      month: Number(iso[2]),
      day: Number(iso[3]),
      hour: 12,
      minute: 0,
      second: 0,
    });
  } else {
    const s = slashDay(value);
    if (!s) return null;
    wall = realWall({
      year: s.year,
      month: order === "mdy" ? s.first : s.second,
      day: order === "mdy" ? s.second : s.first,
      hour: 12,
      minute: 0,
      second: 0,
    });
  }
  if (!wall) return null;
  const ms = wallAsUtc(wall);
  return inRange(ms, now) ? ms : null;
}

/** A file has days of both orders: no one order fits (Q135). */
export class DayOrderConflict extends Error {
  /** A line with a first number over 12 (day first), and one with a second number over 12. */
  readonly dayFirstLine: number;
  readonly monthFirstLine: number;
  constructor(dayFirstLine: number, monthFirstLine: number) {
    super(
      `The dates of this file have two forms: line ${dayFirstLine.toLocaleString("en-US")} has the day first, and line ${monthFirstLine.toLocaleString("en-US")} has the month first. Make every date of the file the same form, then choose the file again.`,
    );
    this.name = "DayOrderConflict";
    this.dayFirstLine = dayFirstLine;
    this.monthFirstLine = monthFirstLine;
  }
}

/**
 * Finds the order of the days of a file, one value at a time (the dry run reads the file one
 * time). `result()` gives the order that the file shows, or null when no value decides it (the
 * setting decides then). It throws a DayOrderConflict when the file shows both.
 */
export class DayOrderScan {
  /** The first line whose first number is over 12, or null. */
  dayFirstLine: number | null = null;
  /** The first line whose second number is over 12, or null. */
  monthFirstLine: number | null = null;

  add(line: number, text: string): void {
    const s = slashDay(text);
    if (!s) return;
    if (s.first > 12 && s.second <= 12) this.dayFirstLine ??= line;
    else if (s.second > 12 && s.first <= 12) this.monthFirstLine ??= line;
  }

  result(): DayOrder | null {
    if (this.dayFirstLine !== null && this.monthFirstLine !== null) {
      throw new DayOrderConflict(this.dayFirstLine, this.monthFirstLine);
    }
    if (this.dayFirstLine !== null) return "dmy";
    if (this.monthFirstLine !== null) return "mdy";
    return null;
  }
}
