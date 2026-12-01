/**
 * Wall-clock times in a time zone, and UTC. With `Intl`, no package, so it runs in a
 * browser and in Node.js.
 *
 * A zone is an IANA name (for example `America/Chicago`), `UTC`, or a fixed offset in the
 * MySQL form (`+00:00`, `-06:00`). Abbreviations such as `CST` are not zones: they are not
 * unique.
 *
 * At a clock change, a wall-clock time can be in the hour that the clock skips (there is no
 * such time) or in the hour that it repeats (there are two). The conversion then picks the
 * same time as JavaScript's Temporal does by default ("compatible"): the earlier of two
 * times, and for a skipped time the time one gap later. It also says that it happened, so
 * the dry run can count these values.
 */

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface ZonedResult {
  /** UTC milliseconds. */
  ms: number;
  /** The time is in the hour that the clock repeats. The earlier time was taken. */
  ambiguous: boolean;
  /** The clock skips this time. The time one gap later was taken. */
  skipped: boolean;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MIXED = Number.NaN;
const CACHE_MAX = 200_000;

/** `YYYY-MM-DD HH:MM:SS`, with optional fractions of a second (which are dropped). */
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,6})?$/;

/** A MySQL DATETIME or TIMESTAMP text as a wall-clock time, or null when it is not a real time. */
export function parseDateTime(text: string): WallTime | null {
  const m = DATETIME.exec(text.trim());
  if (!m) return null;
  const wall: WallTime = {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: Number(m[4]),
    minute: Number(m[5]),
    second: Number(m[6]),
  };
  if (wall.year < 1000 || wall.hour > 23 || wall.minute > 59 || wall.second > 59) return null;
  // Rejects 0000-00-00, month 13, and 2026-02-30.
  const d = new Date(wallAsUtc(wall));
  if (d.getUTCMonth() + 1 !== wall.month || d.getUTCDate() !== wall.day) return null;
  return wall;
}

/** The wall-clock time read as if it were UTC. */
export function wallAsUtc(w: WallTime): number {
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
}

/** `YYYY-MM-DD HH:MM:SS`. */
export function formatWallTime(w: WallTime): string {
  const p = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${p(w.year, 4)}-${p(w.month)}-${p(w.day)} ${p(w.hour)}:${p(w.minute)}:${p(w.second)}`;
}

function wallOfUtc(ms: number): WallTime {
  const d = new Date(ms);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

const OFFSET = /^([+-])(\d{1,2}):(\d{2})$/;

export class TimeZone {
  /** The name as given, for the report. */
  readonly name: string;
  private readonly fixed: number | null;
  private readonly format: Intl.DateTimeFormat | null;
  /** The offset of each UTC hour, or NaN when the offset changes inside that hour. */
  private readonly hours = new Map<number, number>();

  private constructor(name: string, fixed: number | null, format: Intl.DateTimeFormat | null) {
    this.name = name;
    this.fixed = fixed;
    this.format = format;
  }

  /** A zone from an IANA name, `UTC`, or `±HH:MM`. Null when the text is not a zone. */
  static parse(text: string | null | undefined): TimeZone | null {
    const name = (text ?? "").trim();
    if (!name || name.length > 64) return null;
    const offset = OFFSET.exec(name);
    if (offset) {
      const minutes = Number(offset[2]) * 60 + Number(offset[3]);
      if (Number(offset[3]) > 59 || minutes > 14 * 60) return null;
      return new TimeZone(name, (offset[1] === "-" ? -1 : 1) * minutes * 60_000, null);
    }
    if (/^(?:UTC|GMT|Etc\/UTC|Etc\/GMT|Z)$/i.test(name)) return new TimeZone(name, 0, null);
    // Only names in the form of the IANA database: letters, digits, and _ + - /.
    if (!/^[A-Za-z][A-Za-z0-9_+\-/]*$/.test(name)) return null;
    // Abbreviations such as CST or EST are not unique. The IANA database keeps a few as
    // old names, so refuse every name of 2 to 5 capital letters.
    if (/^[A-Z]{2,5}$/.test(name)) return null;
    try {
      const format = new Intl.DateTimeFormat("en-US", {
        timeZone: name,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      });
      return new TimeZone(format.resolvedOptions().timeZone, null, format);
    } catch {
      return null;
    }
  }

  /** True for UTC and `+00:00`: times do not change. */
  get isUtc(): boolean {
    return this.fixed === 0;
  }

  /** The offset (local minus UTC) in milliseconds at a UTC time. */
  offsetAt(ms: number): number {
    if (this.fixed !== null) return this.fixed;
    const hour = Math.floor(ms / HOUR_MS);
    const cached = this.hours.get(hour);
    if (cached !== undefined && !Number.isNaN(cached)) return cached;
    if (cached !== undefined) return this.exactOffset(ms);
    const start = this.exactOffset(hour * HOUR_MS);
    const end = this.exactOffset(hour * HOUR_MS + HOUR_MS - 1000);
    if (this.hours.size >= CACHE_MAX) this.hours.clear();
    this.hours.set(hour, start === end ? start : MIXED);
    return start === end ? start : this.exactOffset(ms);
  }

  private exactOffset(ms: number): number {
    const format = this.format as Intl.DateTimeFormat;
    const seconds = Math.floor(ms / 1000) * 1000;
    const parts: Record<string, number> = {};
    for (const part of format.formatToParts(new Date(seconds))) {
      if (part.type !== "literal") parts[part.type] = Number(part.value);
    }
    const local = Date.UTC(
      parts.year ?? 1970,
      (parts.month ?? 1) - 1,
      parts.day ?? 1,
      (parts.hour ?? 0) % 24,
      parts.minute ?? 0,
      parts.second ?? 0,
    );
    return local - seconds;
  }

  /** The wall-clock time in this zone at a UTC time. */
  wallTime(ms: number): WallTime {
    return wallOfUtc(ms + this.offsetAt(ms));
  }

  /** The UTC time of a wall-clock time in this zone. */
  toUtc(wall: WallTime): ZonedResult {
    const local = wallAsUtc(wall);
    if (this.fixed !== null) return { ms: local - this.fixed, ambiguous: false, skipped: false };
    // A clock change moves the offset at most once in two days, so the offsets of the day
    // before and the day after are the two candidates.
    const before = this.offsetAt(local - DAY_MS);
    const after = this.offsetAt(local + DAY_MS);
    const times: number[] = [];
    for (const offset of before === after ? [before] : [before, after]) {
      const ms = local - offset;
      if (this.offsetAt(ms) === offset) times.push(ms);
    }
    if (times.length === 0) {
      // In the skipped hour: the offset before the change gives the time one gap later.
      if (before !== after) return { ms: local - before, ambiguous: false, skipped: true };
      // The offset changed twice within two days (no real zone does this since 1970).
      const offset = this.offsetAt(local);
      return { ms: local - offset, ambiguous: false, skipped: false };
    }
    times.sort((a, b) => a - b);
    return { ms: times[0] as number, ambiguous: times.length > 1, skipped: false };
  }

  /** True when the clock moved forward exactly at this UTC time (the end of a skipped hour). */
  isForwardChange(ms: number): boolean {
    if (this.fixed !== null) return false;
    return this.offsetAt(ms - 1000) < this.offsetAt(ms);
  }
}
